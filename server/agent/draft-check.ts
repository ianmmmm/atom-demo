import ts from 'typescript'
import { candidate, type Candidate } from '../execution/candidate.ts'
import { parse } from 'acorn'
import { posix } from 'node:path'
import { assertProfile, fullStack, profiles, type Profile } from './profiles.ts'
import { digest, ensure, Fault, fields, sensitive, text } from './guard.ts'

export type Diagnostic = Readonly<{ path: string; code: number; line: number; column: number }>
export type Inspection = {
  candidate: Candidate
  diagnostics: readonly Diagnostic[]
  truncated: boolean
}
export type Reply = { ok: true; inspection: Inspection } | { ok: false; code: string }

/** Validate frontend-only paths and direct imports without fabricating an A1 server entry. */
function frontend(profile: Exclude<Profile, typeof fullStack>, input: unknown): Candidate {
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
      typeof path === 'string' &&
        path.length <= 160 &&
        /^(client|shared)\/(?:[\w-]+\/){0,4}[\w-]+\.\w+$/.test(path) &&
        !path.toLowerCase().split('/').includes('node_modules') &&
        (js
          ? /^client\/.+\.(?:js|css)$/.test(path)
          : path.startsWith('shared/')
            ? path.endsWith('.ts')
            : /\.(?:tsx?|css)$/.test(path)),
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
  ensure(paths.has(profiles[profile].entry), 'MISSING_ENTRY')
  files.sort((a, b) => (a.path < b.path ? -1 : 1))
  for (const { path, source } of files) {
    if (path.endsWith('.css')) {
      ensure(!/@import\b|url\s*\(/i.test(source), 'IMPORT_DENIED')
      continue
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
    ensure(
      !file.referencedFiles.length &&
        !file.typeReferenceDirectives.length &&
        !file.libReferenceDirectives.length &&
        !file.hasNoDefaultLib,
      'IMPORT_DENIED',
    )
    const client = path.startsWith('client/')
    function allowed(name: string): boolean {
      if (client && !js && name === 'react') return true
      if (!/^(?:\.\/|\.\.\/)+(?:[\w-]+\/)*[\w-]+\.\w+$/.test(name)) return false
      const target = posix.join(posix.dirname(path), name)
      return paths.has(target) && (client || target.startsWith('shared/'))
    }
    function visit(node: ts.Node): void {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier
        if (spec) ensure(ts.isStringLiteral(spec) && allowed(spec.text), 'IMPORT_DENIED')
      }
      ensure(
        !ts.isImportEqualsDeclaration(node) &&
          !ts.isImportTypeNode(node) &&
          !ts.isMetaProperty(node) &&
          node.kind !== ts.SyntaxKind.ImportKeyword &&
          !(ts.isIdentifier(node) && node.text === 'require'),
        'IMPORT_DENIED',
      )
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return { files, inputHash: digest(JSON.stringify([profile, files])) }
}

/** Parse only the provided sources. No disk lookups, declaration resolution, emit or evaluation. */
function inspect(input: unknown): Inspection {
  fields(input, ['profile', 'files'])
  assertProfile(input.profile)
  const snapshot =
    input.profile === fullStack ? candidate(input.files) : frontend(input.profile, input.files)
  const diagnostics: Diagnostic[] = []
  const sources = new Map<string, ts.SourceFile>()
  for (const { path, source } of snapshot.files) {
    ensure(!sensitive(source), 'CREDENTIAL')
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
    return { candidate: snapshot, diagnostics: diagnostics.slice(0, 12), truncated: true }
  for (const [path, file] of sources) {
    ensure(program.getSourceFile(path) === file, 'PARSER_FAILED')
    for (const diagnostic of program.getSyntacticDiagnostics(file)) {
      if (diagnostics.length === 12) return { candidate: snapshot, diagnostics, truncated: true }
      const pos = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
      diagnostics.push({
        path,
        code: diagnostic.code,
        line: pos.line + 1,
        column: pos.character + 1,
      })
    }
  }
  return { candidate: snapshot, diagnostics, truncated: false }
}

/** One IPC request per parser process. Never send raw exception messages or stacks. */
process.once('message', (input: unknown) => {
  let reply: Reply
  try {
    reply = { ok: true, inspection: inspect(input) }
  } catch (e) {
    reply = { ok: false, code: e instanceof Fault ? e.code : 'PARSER_FAILED' }
  }
  process.send!(reply, (err: Error | null) => process.exit(err ? 1 : 0))
})
