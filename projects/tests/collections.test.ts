import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../../server/agent/guard.ts'
import {
  contract,
  command,
  compatible,
  exercise,
  extend,
  parseContract,
  validate,
  type Command,
  type Contract,
} from '../../server/execution/collection.ts'
import type { Row } from '../../server/execution/direct/execute.ts'
import { database } from './wire.ts'
import { Dynamic } from '../dynamic.ts'
import { ProjectService } from '../service.ts'
import { Versions } from '../versions.ts'

const item = { name: '纸', stock: 2 }
const v1: Contract = {
  defaults: { name: '', stock: 0 },
  actions: {
    newItem: { kind: 'add', args: item, expect: item },
    receive: { kind: 'patch', args: {}, expect: { stock: 3 } },
  },
}
const v2: Contract = {
  defaults: { ...v1.defaults, shelf: '' },
  actions: {
    ...v1.actions,
    newItem: { kind: 'add', args: item, expect: { ...item, shelf: '' } },
    move: { kind: 'patch', args: { shelf: 'A1' }, expect: { shelf: 'A1' } },
  },
}
test('B3-03 • data declarations and backwards compatibility', () => {
  assert.throws(() => contract({ inputHash: '', files: [] }), /CONTRACT_JSON/)
  assert.throws(
    () =>
      contract({
        inputHash: '',
        files: [{ path: 'shared/contract.ts', source: 'export default make()' }],
      }),
    /CONTRACT_JSON/,
  )
  assert.throws(() => parseContract({ ...v1, defaults: { id: 'x' } }))
  assert.throws(() => parseContract({ ...v1, defaults: { ...v1.defaults, payload: {} } }))
  assert.throws(() =>
    parseContract({ ...v1, actions: { ...v1.actions, list: v1.actions.receive } }),
  )
  compatible(parseContract(v1), parseContract(v2))
  assert.throws(() => compatible(v2, v1))
  assert.throws(() => compatible(v1, { ...v1, defaults: { ...v1.defaults, stock: '0' } }))
  assert.throws(() => extend(v2.defaults, { ...v2, defaults: { ...v2.defaults, shelf: 'B' } }))
  assert.throws(() => compatible(v1, { ...v1, actions: { newItem: v1.actions.newItem! } }))
})
const outcome = (rows: Row[]) => ({ rows, value: rows })
test('B3-03 • forbid operation and record substitution, writes on list and extra fields', () => {
  const id = randomUUID(),
    rows = [
      { id, ...item },
      { id: randomUUID(), ...item },
    ]
  const action = command(v1, { type: 'receive', id })
  for (const wrong of [
    { type: 'move', id },
    { type: 'receive', id, stock: 1 },
    { type: 'receive', id, owner: 'x' },
    { type: 'newItem', name: 'a', stock: '5' },
  ])
    assert.throws(() => command(v1, wrong))
  const altered = [rows[0]!, { ...rows[1]!, stock: 5 }]
  for (const invalid of [
    altered,
    [{ ...rows[0]!, shelf: 'x' }, rows[1]!],
    [{ ...rows[0]!, name: 'a' }, rows[1]!],
    rows.slice(1),
    [...rows].reverse(),
  ])
    assert.throws(() => validate(v1, rows, action, outcome(invalid)))
  assert.throws(() => validate(v1, rows, { type: 'list' }, outcome(altered)))
  assert.throws(() => validate(v1, rows, action, { rows, value: [] }))
})
/** Synthetic backend for protocol tests only. Never execute generated source in local tests. */
function apply(rows: Row[], a: Command, spec: Contract) {
  if (a.type === 'newItem')
    rows.push({ ...spec.defaults, id: randomUUID(), name: a.name, stock: a.stock })
  if (a.type === 'receive' || a.type === 'move') {
    const row = rows.find((r) => r.id === a.id)!
    if (a.type === 'receive') row.stock = Number(row.stock) + 1
    else row.shelf = a.shelf
  }
  return outcome(rows)
}
test('B3-03 • smoke examples check semantics beyond row shape', async () => {
  await exercise(v2, async (rows, a) => apply(rows, a, v2))
  await assert.rejects(
    exercise(v2, async (rows, a) => (a.type === 'receive' ? outcome(rows) : apply(rows, a, v2))),
    /EXAMPLE_receive/,
  )
})

test('B3-03 • synthetic generation, SQL upgrade, hidden field preservation, restore and reopen', async (t) => {
  const { db, store } = await database('collections')
  const bridge = new Dynamic(
    digest('local'),
    async (path, payload) => {
      if (path === '/build') {
        const { approvedHash: inputHash } = payload as { approvedHash: string }
        const js = 'synthetic',
          css = '',
          api = 'test'
        return {
          bundle: {
            inputHash,
            js,
            css,
            api,
            release: digest(JSON.stringify([inputHash, js, css, api])),
          },
        }
      }
      const { rows, action, spec, release } = structuredClone(payload) as {
        rows: Row[]
        action: Command
        spec: Contract
        release: string
      }
      return { release, ...apply(rows, action, spec) }
    },
    true,
  )
  const service = new ProjectService(store, bridge.config, bridge)
  let versions = new Versions(store, bridge)
  t.after(async () => {
    await service.close()
    await db.close()
  })
  const owner = digest(await store.session())
  let project = ''
  async function generate(spec: Contract) {
    const p = project ? (await store.timeline(owner, project, 0)).project : null
    const r = await service.submit(owner, {
      projectId: project || null,
      goal: '使用 React 和 Node.js 做库存应用',
      requestId: randomUUID(),
      baseId: p?.latest ?? null,
      revision: p?.revision ?? 0,
    })
    project = r.projectId
    const header = 'Bearer local',
      run = r.runId
    for (let i = 0; i < 500; i++) {
      const job = bridge.exchange(header, { run })
      if (job.waiting) {
        if ((await store.lookup(owner, r.requestId)).state !== 'running') break
        await wait(20)
        continue
      }
      if (!('kind' in job)) assert.fail()
      let answer: string
      if (job.kind === 'review') answer = job.source.inputHash
      else {
        assert.ok(!job.body.includes('private-location'))
        const state = JSON.parse(JSON.parse(job.body).input[0].content)
        const call = (name: string, args: object) => ({
          type: 'function_call',
          name,
          call_id: randomUUID(),
          arguments: JSON.stringify(args),
        })
        const files = [
          ['shared/contract.ts', 'export default ' + JSON.stringify(spec)],
          ['client/App.tsx', 'export default function App(){return null}'],
          ['server/api.ts', 'export default async function api(){return []}'],
        ]
        const tool = !state.profile
          ? call('select_runtime', { profile: 'atom-react-node-v1', reason: 'test' })
          : state.ref === state.baseRef
            ? call('write_files', {
                baseRef: state.ref,
                changes: files.map(([path, source]) => ({ op: 'put', path, source })),
              })
            : !state.staticPassed
              ? call('check_project', { ref: state.ref })
              : call('finish', { outcome: 'draft', ref: state.ref, reason: null, message: null })
        answer = JSON.stringify({
          id: randomUUID(),
          model: 'review-bridge',
          output: [tool],
          status: 'completed',
          usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
        })
      }
      bridge.exchange(header, { run, id: job.id, answer })
    }
    assert.equal((await store.lookup(owner, r.requestId)).state, 'saved')
    return (await store.timeline(owner, project, 0)).project.latest!
  }
  async function view(id: string) {
    const draft = await store.snapshot(owner, project, id)
    const request = async (input: object) =>
      versions.request(owner, project, draft, input) as Promise<{
        revision: number
        binding: string
        rows: Row[]
        version: number
        snapshot: string
      }>
    const { binding, revision } = await request({})
    let rev = revision
    const post = async (input: object) => {
      const result = await request({ binding, operation: randomUUID(), revision: rev, ...input })
      rev = result.revision
      return result
    }
    const call = async (action: Command) => (await post({ action })).rows
    return {
      call,
      rows: await call({ type: 'list' }),
      promote: (promote: string) => post({ promote }),
    }
  }
  const one = await generate(v1)
  await (await view(one)).promote('adopt')
  const first = await view(one)
  const id = (await first.call({ type: 'newItem', ...item }))[0]!.id
  const two = await generate(v2)
  const trial = await view(two)
  assert.equal(trial.rows[0]!.shelf, '')
  await trial.call({ type: 'move', id, shelf: 'discard' })
  await trial.promote('adopt')
  const current = await view(two)
  assert.equal(current.rows[0]!.shelf, '')
  await current.call({ type: 'move', id, shelf: 'private-location' })
  const old = await view(one)
  assert.ok(!('shelf' in old.rows[0]!))
  const third = await old.promote('restore')
  assert.equal(third.version, 3)
  await assert.rejects(current.call({ type: 'receive', id }), /STALE_PREVIEW/)
  const restored = await view(third.snapshot)
  await restored.call({ type: 'list' })
  await restored.call({ type: 'receive', id })
  await restored.call({ type: 'newItem', name: '墨', stock: 1 })
  const fourth = await (await view(two)).promote('restore')
  versions = new Versions(store, bridge)
  const after = await view(fourth.snapshot)
  assert.equal(fourth.version, 4)
  assert.deepEqual(after.rows[0], { id, name: '纸', stock: 3, shelf: 'private-location' })
  assert.equal(after.rows[1]!.shelf, '')
  assert.equal((await db.query('select * from b3.data')).rows.length, 0)
  // Force a conflicting registration in the disposable database after opening the preview.
  const conflicting = await view(two)
  await db.query('UPDATE b33.data SET registry=$1 WHERE project=$2', [
    JSON.stringify({ ...v2.defaults, shelf: 0 }),
    project,
  ])
  await assert.rejects(conflicting.promote('restore'), /INCOMPATIBLE_FIELD/)
  assert.equal((await store.timeline(owner, project, 0)).project.latest, fourth.snapshot)
  assert.equal((await db.query('select * from b33.versions')).rows.length, 4)
  assert.equal((await db.query('select * from b1.snapshots')).rows.length, 4)
})
