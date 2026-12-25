import { posix } from 'node:path'
import ts from 'typescript'
import { isBuiltin } from 'node:module'
import { browserPackage, dependencyLimit, ImportFault, type ImportIssue } from './import-issue.ts'
import { digest, ensure, fields, sensitive, text } from '../agent/guard.ts'

export const TEMPLATE = 'atom-react-node-v1'
export const templateSpec = Object.freeze({
  id: TEMPLATE,
  entries: Object.freeze(['client/App.tsx', 'server/api.ts']),
  packages: Object.freeze({
    react: '19.3.1',
    'react-dom': '19.3.1',
    typescript: '5.9.3',
    vite: '7.3.8',
  }),
})
const limits = { files: 32, perFile: 65536, total: 262144 }
type Source = Readonly<{ path: string; source: string }>
export type Candidate = Readonly<{ files: readonly Source[]; inputHash: string }>

/** Only accept canonical, case-unambiguous virtual files. No filesystem access. */
function sourceFile(value: unknown): Source {
  fields(value, ['path', 'source'])
  const { path, source } = value
  ensure(
    typeof path === 'string' &&
      path.length <= 160 &&
      /^(client|server|shared)\/(?:[a-zA-Z0-9_-]+\/){0,4}[a-zA-Z0-9_-]+\.(?:ts|tsx|css)$/.test(
        path,
      ) &&
      !path.toLowerCase().split('/').includes('node_modules') &&
      (path.startsWith('client/') || path.endsWith('.ts')),
    'INVALID_PATH',
  )
  ensure(
    text(source, limits.perFile) &&
      !source.includes('\0') &&
      Buffer.byteLength(source) <= limits.perFile,
    'INVALID_SOURCE',
  )
  return Object.freeze({ path, source })
}

/** Check direct edges of a virtual project. A rejected import never reaches the bundler. */
export function checkImports(
  file: Source,
  paths: Set<string>,
  mode: 'full' | 'react' | 'js',
  imports?: Set<string>,
): void {
  const { path, source } = file
  const reject = (offset: number, kind: ImportIssue['kind'], specifier?: string): never => {
    const lines = source.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/)
    throw new ImportFault({
      path,
      line: lines.length,
      column: lines.at(-1)!.length + 1,
      kind,
      ...(specifier && specifier.length <= 128 && !sensitive(specifier) ? { specifier } : {}),
    })
  }
  if (path.endsWith('.css')) {
    const hit = /@import\b|url\s*\(/i.exec(source)
    if (hit) reject(hit.index, 'CSS_RESOURCE')
    return
  }
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
  const directive =
    ast.referencedFiles[0] ?? ast.typeReferenceDirectives[0] ?? ast.libReferenceDirectives[0]
  if (directive || ast.hasNoDefaultLib) reject(directive?.pos ?? 0, 'FORBIDDEN_IMPORT')
  const layer = path.split('/')[0]!
  function inspect(name: string, offset: number): void {
    if (layer === 'client' && mode !== 'js' && name === 'react') return
    if (mode !== 'full' && layer === 'client' && browserPackage(name) && !sensitive(name)) {
      imports?.add(name)
      if (imports && imports.size > dependencyLimit) reject(offset, 'DEPENDENCY_LIMIT', name)
      return
    }
    if (mode === 'full' && layer === 'server' && name === '@atom/server') return
    if (
      /^(?:@[\w-]+\/)?[\w-]+(?:[./][\w-]+)*$/.test(name) &&
      !isBuiltin(name) &&
      !name.startsWith('@atom/')
    )
      reject(offset, 'PACKAGE', name)
    const target = posix.join(posix.dirname(path), name)
    const local = /^(?:\.\/|\.\.\/)+(?:[\w-]+\/)*[\w-]+(?:\.\w+)?$/.test(name)
    if (
      !local ||
      !(target.startsWith(layer + '/') || (mode !== 'js' && target.startsWith('shared/')))
    )
      reject(offset, 'FORBIDDEN_IMPORT')
    if (!posix.extname(name)) reject(offset, 'EXTENSION', name)
    if (mode === 'full' && !/^(?:\.\/|\.\.\/shared\/)[a-zA-Z0-9_/-]+\.(?:ts|tsx|css)$/.test(name))
      reject(offset, 'FORBIDDEN_IMPORT')
    if (!paths.has(target)) reject(offset, 'MISSING_FILE', name)
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier
      if (spec) {
        if (!ts.isStringLiteral(spec)) reject(spec.getStart(ast), 'FORBIDDEN_IMPORT')
        else inspect(spec.text, spec.getStart(ast))
      }
    }
    if (
      ts.isImportEqualsDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      ts.isMetaProperty(node) ||
      node.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node) && node.text === 'require')
    )
      reject(node.getStart(ast), 'FORBIDDEN_IMPORT')
    ts.forEachChild(node, visit)
  }
  visit(ast)
}

/** Validate a complete virtual file set and hash the original UTF-8 text in deterministic path order. */
export function candidate(input: unknown): Candidate {
  ensure(Array.isArray(input) && input.length > 0 && input.length <= limits.files, 'INVALID_FILES')
  const files: Source[] = []
  const paths = new Set<string>(),
    folded = new Set<string>()
  let size = 0
  for (const raw of input) {
    const file = sourceFile(raw)
    size += Buffer.byteLength(file.source)
    ensure(size <= limits.total, 'TOO_LARGE')
    const lower = file.path.toLowerCase()
    ensure(!folded.has(lower), 'DUPLICATE_PATH')
    folded.add(lower)
    paths.add(file.path)
    files.push(file)
  }
  ensure(
    templateSpec.entries.every((e) => paths.has(e)),
    'MISSING_ENTRY',
  )
  files.sort((a, b) => (a.path < b.path ? -1 : 1))
  for (const file of files) checkImports(file, paths, 'full')
  const inputHash = digest(JSON.stringify([templateSpec, files]))
  return Object.freeze({ files: Object.freeze(files), inputHash })
}
