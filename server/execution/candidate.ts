import { posix } from 'node:path'
import ts from 'typescript'
import { digest, ensure, fields, text } from '../agent/guard.ts'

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

/** Check direct dependency edges only. A2 must independently restrict resolution and isolate execution. */
function imports(file: Source, paths: Set<string>): void {
  const { path, source } = file
  if (path.endsWith('.css')) {
    ensure(!/@import\b|url\s*\(/i.test(source), 'IMPORT_DENIED')
    return
  }
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
  ensure(
    !ast.referencedFiles.length &&
      !ast.typeReferenceDirectives.length &&
      !ast.libReferenceDirectives.length &&
      !ast.hasNoDefaultLib,
    'IMPORT_DENIED',
  )
  const layer = path.split('/')[0]!
  function allow(name: string): boolean {
    if (layer === 'client' && name === 'react') return true
    if (layer === 'server' && name === '@atom/server') return true
    if (!/^(?:\.\/|\.\.\/shared\/)[a-zA-Z0-9_/-]+\.(?:ts|tsx|css)$/.test(name)) return false
    const target = posix.join(posix.dirname(path), name)
    return paths.has(target) && (target.startsWith(layer + '/') || target.startsWith('shared/'))
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier
      if (spec) ensure(ts.isStringLiteral(spec) && allow(spec.text), 'IMPORT_DENIED')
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
  for (const file of files) imports(file, paths)
  const inputHash = digest(JSON.stringify([templateSpec, files]))
  return Object.freeze({ files: Object.freeze(files), inputHash })
}
