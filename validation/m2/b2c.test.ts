import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { resolve } from 'node:path'
import { digest } from '../../server/agent/guard.ts'
import { unpack } from '../../server/execution/direct/artifact.ts'
import { result } from '../../server/execution/direct/execute.ts'
import { compile } from '../../server/execution/direct/build.ts'
import { catalog, parseAction, verify, isSample, type Sample } from './b2c/policy.ts'
import { sources } from './b2c/source.ts'

test('C • match reviewed full-stack snapshots and type-check the bridge without executing the applications', () => {
  const opts: ts.CompilerOptions = {
    noEmit: true,
    strict: true,
    types: [],
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.ReactJSX,
  }
  for (const name of Object.keys(catalog) as Sample[]) {
    const files = sources[name]
    assert.equal(files.inputHash, catalog[name])
    const host = ts.createCompilerHost(opts)
    const root = resolve('validation/m2/a1')
    const entry = resolve(root, 'entry.tsx')
    const inputs = new Map(
      files.files
        .filter((f) => !f.path.endsWith('.css'))
        .map((f) => [resolve(root, f.path), f.source]),
    )
    inputs.set(entry, readFileSync('server/execution/direct/entry.tsx.in', 'utf8'))
    const read = host.readFile,
      exists = host.fileExists
    host.fileExists = (p) => inputs.has(resolve(p)) || exists(p)
    host.readFile = (p) => inputs.get(resolve(p)) ?? read(p)
    const program = ts.createProgram([...inputs.keys(), resolve(root, 'template.d.ts')], opts, host)
    assert.deepEqual(
      ts.getPreEmitDiagnostics(program).map((d) => d.code),
      [],
      name,
    )
  }
})
test('C • approval mismatch and cancellation prevent materializing a job', async () => {
  await assert.rejects(compile(sources.todo1, catalog.book1, new AbortController().signal), /STALE/)
  await assert.rejects(compile(sources.todo1, catalog.todo1, AbortSignal.abort()), /CANCELLED/)
})
test('C • changing frontend, backend or approved source invalidates the release', () => {
  const inputHash = catalog.book1,
    js = 'client',
    css = 'style',
    api = 'api'
  const release = digest(JSON.stringify([inputHash, js, css, api]))
  const artifact = { inputHash, js, css, api, release }
  assert.deepEqual(unpack(artifact, artifact), artifact)
  for (const override of [
    { api: 'other' },
    { css: 'other' },
    { js: 'other' },
    { inputHash: catalog.book2 },
    { release: digest('other') },
    { command: 'build' },
  ])
    assert.throws(() => unpack({ ...artifact, ...override }, artifact))
})
test('C • reject unexpected fields, unknown samples, duplicate IDs and extra mutations', () => {
  for (const name of ['__proto__', 'book3', 'api', '../todo1', null])
    assert.equal(isSample(name), false)
  const id = randomUUID()
  const before = [{ id, title: 'a', done: false }]
  for (const action of [
    { type: 'add', title: ' ' },
    { type: 'read', id },
    { type: 'list', api: 'changed' },
    { type: 'toggle', id, project: 'a' },
  ])
    assert.throws(() => parseAction('todo1', action))
  assert.throws(
    () => result(JSON.stringify({ rows: [...before, ...before], value: [] })),
    /INVALID_ROW/,
  )
  const toggle = parseAction('todo1', { type: 'toggle', id })
  const rows = [{ ...before[0]!, done: true }]
  assert.deepEqual(
    verify('todo2', before, toggle, result(JSON.stringify({ rows, value: rows }))),
    rows,
  )
  assert.equal(before[0]!.done, false)
  assert.throws(() => verify('todo1', before, toggle, { rows, value: before }), /BAD_RESULT/)
  assert.throws(
    () => verify('todo2', before, { type: 'list' }, { rows, value: rows }),
    /BAD_RESULT/,
  )
  const added = { id: randomUUID(), title: 'b', read: false }
  assert.deepEqual(
    verify('book2', [], { type: 'add', title: 'b' }, { rows: [added], value: [added] }),
    [added],
  )
  assert.throws(
    () => verify('todo2', [], { type: 'add', title: 'b' }, { rows: [added], value: [added] }),
    /BAD_RESULT/,
  )
})
