import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidate } from '../../server/execution/candidate.ts'
import { parseContract, validate } from '../../server/execution/collection.ts'
import { managed, executeManaged, checkManaged, verifyManaged } from '../managed.ts'
import { buildManaged } from '../managed-build.ts'

const spec = parseContract({
  defaults: { title: '', done: false },
  actions: {
    add: { kind: 'add', args: { title: 'Read' }, expect: { title: 'Read', done: false } },
    setDone: { kind: 'patch', args: { done: true }, expect: { done: true } },
  },
})
const marker = 'export default "atom:collection-v1"'
function snapshot(api = marker, extra = false) {
  return candidate([
    { path: 'client/App.tsx', source: 'export default function App(){return <p>Test</p>}' },
    { path: 'server/api.ts', source: api },
    { path: 'shared/contract.ts', source: 'export default ' + JSON.stringify(spec) },
    ...(extra ? [{ path: 'server/extra.ts', source: 'export const x=1' }] : []),
  ])
}

test('B3-05-03 • one fixed handler accepts declared fields and patches only the selected row', async () => {
  verifyManaged(spec)
  await checkManaged(spec, AbortSignal.timeout(10000))
  const action = { type: 'add', title: 'New' }
  const first = validate(spec, [], action, await executeManaged(spec, [], action))
  assert.equal(first[0]!.done, false)
  const records = validate(spec, first, action, await executeManaged(spec, first, action))
  const patch = { type: 'setDone', id: records[0]!.id, done: true }
  const after = validate(spec, records, patch, await executeManaged(spec, records, patch))
  assert.equal(after[0]!.done, true)
  assert.deepEqual(after[1], records[1])
  assert.equal(records[0]!.done, false)
  for (const invalid of [
    { ...patch, title: 'Other' },
    { ...patch, done: 'yes' },
    { type: 'delete', id: patch.id },
  ])
    await assert.rejects(executeManaged(spec, records, invalid))
  const abort = AbortSignal.abort()
  await assert.rejects(checkManaged(spec, abort), /CANCELLED/)
})

test('B3-05-03 • marker does not authorize executable sources, hidden server files, schema drift or a downgrade of custom logic', async () => {
  const signal = AbortSignal.timeout(8000)
  const custom = snapshot(marker + '; export const x=1')
  assert(!managed(custom))
  await assert.rejects(buildManaged(custom, undefined, {}, signal), /TARGET/)
  for (const [source, base, registry, diagnostic] of [
    [snapshot(marker, true), undefined, {}, 'SCHEMA_MANAGED_SERVER_FILES'],
    [snapshot(), custom, {}, 'SCHEMA_KEEP_CUSTOM_API'],
    [snapshot(), undefined, { done: 1 }, 'SCHEMA_INCOMPATIBLE_FIELD'],
  ] as const) {
    assert.deepEqual(await buildManaged(source, base, registry, signal), { ok: false, diagnostic })
  }
  const changed = structuredClone(spec)
  changed.actions.setDone!.args = { title: 'New' }
  assert.throws(() => verifyManaged(changed), /MANAGED_FIELDS/)
})
