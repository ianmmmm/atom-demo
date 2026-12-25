import ts from 'typescript'
import { dependencyFile, dependencySummary, type Dependency } from './browser-dependencies.ts'
import { ImportFault, requireEntries, type ImportIssue } from '../execution/import-issue.ts'
import { checkImports, candidate, type Candidate } from '../execution/candidate.ts'
import { parse } from 'acorn'
import { assertProfile, fullStack, profiles, type Profile } from './profiles.ts'
import { digest, ensure, Fault, fields, sensitive, text } from './guard.ts'

export type Diagnostic = Readonly<{ path: string; code: number; line: number; column: number }>
export type Inspection = {
  candidate: Candidate
  dependencies: readonly Dependency[]
  diagnostics: readonly Diagnostic[]
  truncated: boolean
}
export type Reply =
  | { ok: true; inspection: Inspection }
  | { ok: false; code: string; diagnostic?: ImportIssue }

/** Validate frontend-only paths and direct imports without fabricating an A1 server entry. */
function frontend(
  profile: Exclude<Profile, typeof fullStack>,
  input: unknown,
): Pick<Inspection, 'candidate' | 'dependencies'> {
  ensure(Array.isArray(input) && input.length && input.length <= 32, 'INVALID_FILES')
  const files: Candidate['files'][number][] = []
  const names = new Set<string>()
  const paths = new Set<string>()
  const js = profile === 'static-js-v1'
  let bytes = 0
  for (const raw of input) {
    fields(raw, ['path', 'source'])
    const { path, source } = raw
    ensure(
      path === dependencyFile ||
        (typeof path === 'string' &&
          path.length <= 160 &&
          /^(client|shared)\/(?:[\w-]+\/){0,4}[\w-]+\.\w+$/.test(path) &&
          !path.toLowerCase().split('/').includes('node_modules') &&
          (js
            ? /^client\/.+\.(?:js|css)$/.test(path)
            : path.startsWith('shared/')
              ? path.endsWith('.ts')
              : /\.(?:tsx?|css)$/.test(path))),
      'INVALID_PATH',
    )
    ensure(!names.has(path.toLowerCase()), 'DUPLICATE_PATH')
    ensure(
      text(source, 65536) && !source.includes('\0') && Buffer.byteLength(source) <= 65536,
      'INVALID_SOURCE',
    )
    bytes += Buffer.byteLength(source)
    ensure(bytes <= 262144, 'TOO_LARGE')
    names.add(path.toLowerCase())
    paths.add(path)
    files.push({ path, source })
  }
  requireEntries(paths, [profiles[profile].entry])
  files.sort((a, b) => (a.path < b.path ? -1 : 1))
  const imports = new Set<string>()
  for (const file of files)
    if (file.path !== dependencyFile) checkImports(file, paths, js ? 'js' : 'react', imports)
  const dependencies = dependencySummary(
    files.find((f) => f.path === dependencyFile)?.source,
    imports,
  )
  return { candidate: { files, inputHash: digest(JSON.stringify([profile, files])) }, dependencies }
}

/** Parse only the provided sources. No disk lookups, declaration resolution, emit or evaluation. */
function inspect(input: unknown): Inspection {
  fields(input, ['profile', 'files'])
  assertProfile(input.profile)
  const { candidate: snapshot, dependencies } =
    input.profile === fullStack
      ? { candidate: candidate(input.files), dependencies: [] }
      : frontend(input.profile, input.files)
  const diagnostics: Diagnostic[] = []
  const sources = new Map<string, ts.SourceFile>()
  for (const { path, source } of snapshot.files) {
    ensure(!sensitive(source), 'CREDENTIAL')
    if (path === dependencyFile) continue
    if (path.endsWith('.js')) {
      try {
        parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
      } catch (error) {
        if (!(error instanceof SyntaxError) || !('loc' in error)) throw error
        const loc = error.loc as { line: number; column: number }
        diagnostics.push({ path, code: 1000, line: loc.line, column: loc.column + 1 })
      }
    } else if (!path.endsWith('.css'))
      sources.set(path, ts.createSourceFile(path, source, ts.ScriptTarget.Latest))
  }
  const host: ts.CompilerHost = {
    getSourceFile: (name) => sources.get(name),
    getDefaultLibFileName: () => '',
    writeFile: () => {
      throw new Fault('UNEXPECTED_EMIT')
    },
    getCurrentDirectory: () => '',
    getDirectories: () => [],
    fileExists: (name) => sources.has(name),
    readFile: (name) => sources.get(name)?.text,
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  }
  const program = ts.createProgram(
    [...sources.keys()],
    {
      types: [],
      noLib: true,
      noResolve: true,
      noEmit: true,
      target: ts.ScriptTarget.Latest,
      jsx: ts.JsxEmit.ReactJSX,
    },
    host,
  )
  if (diagnostics.length > 12)
    return {
      candidate: snapshot,
      dependencies,
      diagnostics: diagnostics.slice(0, 12),
      truncated: true,
    }
  for (const [path, file] of sources) {
    ensure(program.getSourceFile(path) === file, 'PARSER_FAILED')
    for (const diagnostic of program.getSyntacticDiagnostics(file)) {
      if (diagnostics.length === 12)
        return { candidate: snapshot, dependencies, diagnostics, truncated: true }
      const pos = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
      diagnostics.push({
        path,
        code: diagnostic.code,
        line: pos.line + 1,
        column: pos.character + 1,
      })
    }
  }
  return { candidate: snapshot, dependencies, diagnostics, truncated: false }
}

/** One IPC request per parser process. Never send raw exception messages or stacks. */
process.once('message', (input: unknown) => {
  let reply: Reply
  try {
    reply = { ok: true, inspection: inspect(input) }
  } catch (e) {
    reply = {
      ok: false,
      code: e instanceof Fault ? e.code : 'PARSER_FAILED',
      ...(e instanceof ImportFault ? { diagnostic: e.diagnostic } : {}),
    }
  }
  process.send!(reply, (err: Error | null) => process.exit(err ? 1 : 0))
})
