import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ProjectDraft, compareFiles } from '../server/agent/drafts.ts'
import { samples } from './execution-fixture.ts'
import { Fault } from '../server/agent/guard.ts'

const base = samples.todo
const put = (path: string, source: string) => ({ op: 'put', path, source })
const del = (path: string) => ({ op: 'delete', path, source: null })
const batch = (baseRef: string | null, ...changes: unknown[]) => ({ baseRef, changes })
const initial = batch(null, ...base.files.map((f) => put(f.path, f.source)).reverse())
const app = 'client/App.tsx',
  style = 'client/app.css',
  row = 'client/Row.tsx'
const original = (path: string) => base.files.find((f) => f.path === path)!.source
const error = (code: string) => (e: unknown) => e instanceof Fault && e.code === code

test('B1 • first batch freezes five files, then a second run changes only two', async () => {
  const first = await ProjectDraft.open('first')
  const written = await first.write(initial)
  assert.equal(written.changes.length, 5)
  assert.ok(written.changes.every((f) => f.kind === 'added'))
  assert.equal(written.inputHash, base.inputHash)
  assert.equal(JSON.stringify(written).includes('useState'), false)
  assert.throws(() => first.finish(written.ref), error('UNCHECKED'))
  const checked = first.check(written.ref)
  assert.equal(checked.ok, true)
  assert.equal(checked.runId, 'first')
  assert.deepEqual(checked.skipped, ['types', 'build', 'runtime', 'business'])
  const saved = first.finish(written.ref)
  assert.deepEqual(saved.candidate, base)
  assert.ok(Object.isFrozen(saved.candidate.files[0]))
  const next = await ProjectDraft.open('second', saved.candidate)
  assert.notEqual(next.ref, written.ref)
  await assert.rejects(next.write(batch(written.ref, del(row))), error('STALE_REF'))
  const current = await next.write(
    batch(
      next.ref,
      put(style, original(style) + '\r\n'),
      put(app, original(app).replace('我的待办', '今日待办')),
    ),
  )
  assert.deepEqual(
    current.changes.map((f) => [f.path, f.kind]),
    [
      [app, 'modified'],
      [style, 'modified'],
    ],
  )
  assert.deepEqual(next.read(next.baseRef!), base)
  assert.equal(next.check(current.ref).ok, true)
  const result = next.finish(current.ref)
  assert.deepEqual(result.changes, current.changes)
  assert.equal(result.baseHash, base.inputHash)
  assert.deepEqual(
    result.candidate.files.filter((f) => ![app, style].includes(f.path)),
    base.files.filter((f) => ![app, style].includes(f.path)),
  )
  assert.equal(saved.candidate.files.find((f) => f.path === app)!.source, original(app))
  assert.equal(
    next.read(current.ref).files.find((f) => f.path === style)!.source,
    original(style) + '\r\n',
  )
})

test('B1 • delete and replace references atomically, independent of operation order', async () => {
  const draft = await ProjectDraft.open('move', base)
  const ref = draft.ref
  const result = await draft.write(
    batch(
      ref,
      del(row),
      put('client/Item.tsx', original(row)),
      put(app, original(app).replace('./Row.tsx', './Item.tsx')),
    ),
  )
  assert.deepEqual(
    result.changes.map((d) => d.kind),
    ['modified', 'added', 'deleted'],
  )
  assert.deepEqual(compareFiles(base, draft.read(result.ref)), result.changes)
  assert.ok(result.changes[2]!.before?.hash === result.changes[1]!.after?.hash)
  assert.ok(draft.check(result.ref).ok)
  assert.equal(draft.finish(result.ref).candidate.files.length, 5)
})

test('B1 • failed batch preserves bytes, evidence and available writes', async () => {
  const draft = await ProjectDraft.open('atomic')
  const { ref } = await draft.write(initial)
  const receipt = draft.check(ref)
  const valid = put(style, 'main {color: blue}')
  for (const [bad, code] of [
    [batch(ref), 'INVALID_CHANGES'],
    [batch(ref, valid, valid), 'DUPLICATE_PATH'],
    [batch(ref, valid, del('client/APP.css')), 'DUPLICATE_PATH'],
    [batch(ref, valid, del(app)), 'MISSING_ENTRY'],
    [batch(ref, valid, del(row)), 'IMPORT_DENIED'],
    [batch(ref, valid, del('client/missing.ts')), 'MISSING_FILE'],
    [batch(ref, valid, put('client/../../server/x.ts', 'x')), 'INVALID_PATH'],
    [batch(ref, valid, put('client/app.tsx', 'x')), 'DUPLICATE_PATH'],
    [batch(ref, valid, put('server/deep.ts', "import '../client/App.tsx'")), 'IMPORT_DENIED'],
    [batch(ref, valid, put('client/x.ts', '字'.repeat(22000))), 'INVALID_SOURCE'],
    [batch(ref, valid, { ...del(row), source: '' }), 'INVALID_CHANGE'],
    [batch(ref, valid, { ...del(row), id: 'other' }), 'INVALID'],
    [
      batch(ref, valid, put('client/x.ts', 'const apiKey="sk-test_credentials_12345"')),
      'CREDENTIAL',
    ],
    [{ ...batch(ref, valid), project: 'other' }, 'INVALID'],
  ] as const) {
    await assert.rejects(draft.write(bad), error(code), code)
    assert.equal(draft.ref, ref)
    assert.equal(draft.writes, 1)
    assert.equal(draft.finish(ref).evidence, receipt)
    assert.deepEqual(draft.read(ref), base)
  }
})

test('B1 • repeated bytes cost nothing, every actual write invalidates prior evidence', async () => {
  const draft = await ProjectDraft.open('limits')
  const a = await draft.write(initial)
  const evidence = draft.check(a.ref)
  const repeat = await draft.write(batch(a.ref, put(app, original(app))))
  assert.equal(repeat.ref, a.ref)
  assert.equal(repeat.changed, false)
  assert.equal(draft.finish(a.ref).evidence, evidence)
  const b = await draft.write(batch(a.ref, put(style, 'main{}')))
  assert.equal(draft.writes, 2)
  assert.throws(() => draft.read(a.ref), error('STALE_REF'))
  assert.throws(() => draft.check(a.ref), error('STALE_REF'))
  assert.throws(() => draft.finish(b.ref), error('UNCHECKED'))
  await assert.rejects(
    draft.write(batch(b.ref, put(style, 'main{color:red}'))),
    error('WRITE_LIMIT'),
  )
  assert.equal((await draft.write(batch(b.ref, put(style, 'main{}')))).changed, false)
  assert.equal(draft.check(b.ref).ok, true)
  assert.equal(draft.finish(b.ref).evidence.ref, b.ref)
})

test('B1 • syntax failures stay repairable without leaking source or claiming type checks', async () => {
  const draft = await ProjectDraft.open('syntax', base)
  const problem = 'export default function Book(){\n return <div>untrusted_text</span>\n}'
  const bad = await draft.write(batch(draft.ref, put(app, problem)))
  const failed = draft.check(bad.ref)
  assert.equal(failed.ok, false)
  assert.equal(failed.diagnostics[0]?.path, app)
  assert.equal(failed.diagnostics[0]?.line, 2)
  assert.ok(!JSON.stringify(failed).includes('untrusted_text'))
  assert.throws(() => draft.finish(bad.ref), error('UNCHECKED'))
  const fixed = await draft.write(batch(bad.ref, put(app, problem.replace('</span>', '</div>'))))
  assert.equal(draft.check(fixed.ref).ok, true)
  assert.equal(draft.finish(fixed.ref).changes.length, 1)
  const types = await ProjectDraft.open('types')
  const t = await types.write(
    batch(null, ...samples.compile.files.map((f) => put(f.path, f.source))),
  )
  assert.equal(types.check(t.ref).ok, true)
  assert.ok(types.check(t.ref).skipped.includes('types'))
})

test('B1 • reject baseline corruption, empty commits and net zero changes', async () => {
  await assert.rejects(
    ProjectDraft.open('wrong', { ...base, inputHash: 'bad' }),
    error('SNAPSHOT_CONFLICT'),
  )
  const draft = await ProjectDraft.open('revert', base)
  assert.throws(() => draft.finish(draft.ref!), error('NO_CHANGES'))
  const a = await draft.write(batch(draft.ref, put(style, 'main{}')))
  const b = await draft.write(batch(a.ref, put(style, original(style))))
  assert.notEqual(b.ref, draft.baseRef)
  draft.check(b.ref)
  assert.throws(() => draft.finish(b.ref), error('NO_CHANGES'))
})

test('B1 • competing writes cannot commit twice and abort does not change the current snapshot', async () => {
  const draft = await ProjectDraft.open('race', base)
  const attempts = await Promise.allSettled(
    ['a', 'b'].map((v) => draft.write(batch(draft.ref, put(style, v + '{}')))),
  )
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
  const failed = attempts.find((r) => r.status === 'rejected')
  assert.ok(failed && error('STALE_REF')(failed.reason))
  const ref = draft.ref
  const cancel = new AbortController()
  const pending = draft.write(batch(ref, put(style, 'c{}')), cancel.signal)
  cancel.abort()
  await assert.rejects(pending, error('CANCELLED'))
  assert.equal(draft.ref, ref)
  assert.equal(draft.writes, 1)
})

test('B1 • a book collection can reuse the generic Store contract without any task fields', async () => {
  const draft = await ProjectDraft.open('books')
  const result = await draft.write(
    batch(
      null,
      put(
        'shared/books.ts',
        'export type Book = { id:string; title:string; author:string; read:boolean }',
      ),
      put(
        app,
        `import { useState } from 'react'
 import type { Book } from '../shared/books.ts'
 export default function App({books}:{books:Book[]}) {
   const [unread,setUnread]=useState(false)
   return <button onClick={()=>setUnread(!unread)}>{books.filter(b=>!unread||!b.read).length}</button>
 }`,
      ),
      put(
        'server/api.ts',
        `import type { Store } from '@atom/server'
 import type { Book } from '../shared/books.ts'
 export default async function api(id:string,store:Store<Book>) {
   await store.patch(id,{read:true})
   return store.list()
 }`,
      ),
    ),
  )
  assert.equal(draft.check(result.ref).ok, true)
  assert.equal(draft.finish(result.ref).candidate.files.length, 3)
})

test('B1 • diagnostics are bounded, immutable and limited to codes and locations', async () => {
  const draft = await ProjectDraft.open('broken')
  const written = await draft.write(
    batch(
      null,
      put(app, 'export default function App(){return null}'),
      put('server/api.ts', 'const bad = ;\n'.repeat(22)),
    ),
  )
  const check = draft.check(written.ref)
  assert.equal(check.truncated, true)
  assert.equal(check.diagnostics.length, 12)
  assert.deepEqual(Object.keys(check.diagnostics[0]!).sort(), ['code', 'column', 'line', 'path'])
  assert.ok(Object.isFrozen(check.diagnostics) && Object.isFrozen(check.diagnostics[0]))
  assert.equal(check.diagnostics[0]!.path, 'server/api.ts')
  await assert.rejects(
    ProjectDraft.open('reload', draft.read(written.ref)),
    error('SNAPSHOT_CONFLICT'),
  )
})

test('B1 • merged file count, UTF-8 size and cancellation are checked before dispatch', async () => {
  const draft = await ProjectDraft.open('bounds', base)
  const more = Array.from({ length: 28 }, (_, i) => put('client/file' + i + '.ts', 'export {}'))
  await assert.rejects(draft.write(batch(draft.ref, ...more)), error('INVALID_FILES'))
  const large = more.slice(0, 4).map((c) => ({ ...c, source: 'a'.repeat(65536) }))
  await assert.rejects(draft.write(batch(draft.ref, ...large)), error('TOO_LARGE'))
  const signal = AbortSignal.abort()
  await assert.rejects(ProjectDraft.open('closed', undefined, signal), error('CANCELLED'))
  await assert.rejects(
    draft.write(batch(draft.ref, put(style, 'main{}')), signal),
    error('CANCELLED'),
  )
  assert.equal(draft.writes, 0)
  assert.equal(draft.ref, draft.baseRef)
})
