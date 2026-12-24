import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { candidate, type Candidate } from '../server/execution/candidate.ts'
const root = fileURLToPath(new URL('../validation/m2/a1/', import.meta.url))
const files = [
  'client/App.tsx',
  'client/Row.tsx',
  'client/app.css',
  'shared/tasks.ts',
  'server/api.ts',
].map((path) => ({ path, source: readFileSync(resolve(root, path), 'utf8') }))

/** Derive each fault from one verified edit. Fail on fixture drift instead of checking a duplicate. */
function edit(path: string, needle: string, replacement: string): Candidate {
  const target = files.find((f) => f.path === path)
  if (!target || target.source.split(needle).length !== 2)
    throw new Error('A1 fixture drift: ' + path)
  return candidate(
    files.map((f) => (f === target ? { path, source: f.source.replace(needle, replacement) } : f)),
  )
}
const app = 'client/App.tsx'
export const samples = Object.freeze({
  todo: candidate(files),
  compile: edit('server/api.ts', 'title, done: false', "title, done: 'false'"),
  runtime: edit(app, 'const visible =', "throw new Error('A1_RENDER_FAILURE')\n  const visible ="),
  mount: edit(app, 'return (\n    <main>', 'return null\n  return (\n    <main>'),
  interaction: edit(app, '!openOnly || !task.done', '!openOnly || task.done'),
})

/** Type-check fixture overlays with no JS emission or execution. Never use this host for unknown inputs. */
export function diagnostics(): Record<string, number[]> {
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2023,
  }
  const results: Record<string, number[]> = {}
  for (const [kind, sample] of Object.entries(samples)) {
    const host = ts.createCompilerHost(options)
    const disk = host.readFile
    const overlay = new Map(
      sample.files
        .filter((f) => !f.path.endsWith('.css'))
        .map((f) => [resolve(root, f.path), f.source]),
    )
    host.readFile = (path) => overlay.get(resolve(path)) ?? disk(path)
    const program = ts.createProgram(
      [resolve(root, 'template.d.ts'), ...overlay.keys()],
      options,
      host,
    )
    results[kind] = ts.getPreEmitDiagnostics(program).map((d) => d.code)
  }
  return results
}
