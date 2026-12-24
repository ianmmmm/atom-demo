import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decode, unpack, digest, verifyChange } from './protocol.ts'
const p = {
  source: [],
  client: ['demo', 'style'],
  server: 'sample',
  build: '11111111-1111-1111-1111-111111111111',
}
const manifest = {
  template: {},
  node: process.version,
  source: digest('[{},[]]'),
  client: digest(JSON.stringify(p.client)),
  server: digest(p.server),
}
test('bind source and both artifacts before import', () => {
  assert.deepEqual(unpack(Buffer.from(JSON.stringify(p)), manifest), p)
  for (const key of ['source', 'server', 'client', 'build'])
    assert.throws(() => unpack(Buffer.from(JSON.stringify({ ...p, [key]: 'broken' })), manifest))
  assert.throws(() => unpack(Buffer.alloc(1048577), manifest))
})
test('reject unsupported input, scope injection and invalid fields', () => {
  for (const action of [
    { type: 'list', project: 1 },
    { type: 'toggle', id: 'x' },
    { type: 'add', title: ' ' },
    { type: 'drop' },
    null,
  ])
    assert.throws(() => decode(action))
  assert.deepEqual(decode({ type: 'add', title: ' test ' }), { type: 'add', title: 'test' })
})
test('accept only requested mutations, even for duplicate titles', () => {
  const rows = [
    { id: 'a', title: 'same', done: false },
    { id: 'b', title: 'same', done: false },
  ]
  const expected = [{ ...rows[0]!, done: true }, rows[1]!]
  assert.deepEqual(verifyChange(rows, { type: 'toggle', id: 'a' }, '', expected), expected)
  assert.throws(() => verifyChange(rows, { type: 'toggle', id: 'b' }, '', expected))
  assert.throws(() => verifyChange(rows, { type: 'list' }, '', expected))
  assert.throws(() => verifyChange(rows, { type: 'add', title: 'same' }, 'c', rows))
  assert.equal(rows[0]!.done, false)
})
