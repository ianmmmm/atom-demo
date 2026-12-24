import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../../server/agent/guard.ts'
import { database } from './wire.ts'
import { createProjectApi } from '../api.ts'
import { ProjectService } from '../service.ts'
import { sampleConfig } from '../sample.ts'
import { createTodo, revisions } from '../prompts.ts'
import { Versions, type Runner } from '../versions.ts'

test('B3 • SQL transactions, disposable trials, version ancestry, lost receipts, stale writes and restart with synthetic runner', async (t) => {
  const { db, store } = await database(true)
  const service = new ProjectService(store, sampleConfig(true))
  let fail = false
  let beforeReturn: (() => Promise<void>) | undefined
  const runner: Runner = {
    async open() {
      return { client: 'fixture', style: '' }
    },
    async execute(_, records, action) {
      if (fail) throw Error('offline')
      const rows = structuredClone(records)
      if (action.type === 'add') rows.push({ id: randomUUID(), title: action.title, done: false })
      if (beforeReturn && action.type === 'add') await beforeReturn()
      return { rows, value: rows }
    },
  }
  const host = 'versions.test',
    origin = 'https://' + host
  let api = createProjectApi(host, service, new Versions(store, runner))
  t.after(async () => {
    await api.close()
    await db.close()
  })
  async function identity() {
    const res = await api.inject({
      method: 'POST',
      url: '/api/b1/session',
      headers: { host, origin },
      payload: {},
    })
    assert.ok(res.json().versions)
    return {
      host,
      origin,
      cookie: String(res.headers['set-cookie']).split(';')[0]!,
      'x-atom-csrf': res.json().csrf,
    }
  }
  const headers = await identity(),
    outsider = await identity()
  const owner = digest(headers.cookie.split('=')[1]!)
  let project = ''
  async function submit(goal: string) {
    const h = project ? (await store.timeline(owner, project, 0)).project : null
    const requestId = randomUUID()
    let r = await service.submit(owner, {
      projectId: project || null,
      requestId,
      goal,
      revision: h?.revision ?? 0,
      baseId: h?.latest ?? null,
    })
    for (let i = 0; r.state === 'running' && i < 800; i++) {
      await wait(20)
      r = await store.lookup(owner, requestId)
    }
    assert.equal(r.state, 'saved')
    project = r.projectId
    return (await store.timeline(owner, project, 0)).project.latest!
  }
  async function post(id: string, payload: object, expected = 200, auth = headers) {
    const r = await api.inject({
      method: 'POST',
      url: '/api/b1/projects/' + project + '/snapshots/' + id + '/preview',
      headers: auth,
      payload,
    })
    assert.equal(r.statusCode, expected, r.body.slice(0, 150))
    return r.json()
  }
  async function view(id: string, mode: string) {
    const { binding, revision, mode: actual } = await post(id, {})
    assert.equal(actual, mode)
    let seq = revision
    const body = (data: object) => ({ binding, revision: seq, operation: randomUUID(), ...data })
    const call = async (action: object) => {
      const response = await post(id, body({ action }))
      seq = response.revision
      return response.rows
    }
    const list = () => call({ type: 'list' })
    const rows = await list()
    const promote = () => body({ promote: mode === 'history' ? 'restore' : 'adopt' })
    return { rows, body, call, list, promote }
  }
  const one = await submit(createTodo)
  await post(one, {}, 404, outsider)
  const trial = await view(one, 'trial')
  await trial.call({ type: 'add', title: 'discard' })
  const adoption = trial.promote()
  assert.equal((await post(one, adoption)).version, 1)
  assert.equal((await post(one, adoption)).replayed, true)
  const original = await view(one, 'current')
  assert.deepEqual(original.rows, [])
  const write = original.body({ action: { type: 'add', title: 'keep' } })
  await post(one, write)
  assert.equal((await post(one, write)).replayed, true)
  await post(one, { ...write, action: { type: 'add', title: 'different' } }, 409)
  const two = await submit(revisions[0])
  const second = await view(two, 'trial')
  assert.equal(second.rows[0].title, 'keep')
  assert.equal((await post(two, second.promote())).version, 2)
  const three = await submit(revisions[2])
  const third = await view(three, 'trial')
  await post(three, third.promote())
  const old = await view(two, 'history')
  await old.call({ type: 'add', title: 'discard' })
  const current = await view(three, 'current')
  assert.equal(current.rows.length, 1)
  const restore = old.promote()
  fail = true
  await post(two, restore, 503)
  fail = false
  assert.equal((await store.timeline(owner, project, 0)).project.latest, three)
  beforeReturn = async () => {
    assert.equal((await post(two, restore)).version, 4)
  }
  await post(three, current.body({ action: { type: 'add', title: 'late' } }), 409)
  beforeReturn = undefined
  const fourth = await post(two, restore)
  assert.equal(fourth.version, 4)
  assert.ok(fourth.replayed)
  const stored = await store.snapshot(owner, project, fourth.snapshot)
  const source = await store.snapshot(owner, project, two)
  assert.deepEqual(stored.materials, source.materials)
  assert.deepEqual(stored.candidate, source.candidate)
  assert.equal(stored.parent, three)
  const next = await submit(revisions[2])
  assert.equal((await store.snapshot(owner, project, next)).parent, fourth.snapshot)
  const v3 = await view(three, 'history')
  const fifth = await post(three, v3.promote())
  assert.equal(fifth.version, 5)
  await api.close()
  api = createProjectApi(
    host,
    new ProjectService(store, sampleConfig(true)),
    new Versions(store, runner),
  )
  const after = await view(fifth.snapshot, 'current')
  assert.deepEqual(
    after.rows.map((r: { title: string }) => r.title),
    ['keep'],
  )
  assert.equal((await post(two, restore)).version, 4)
  assert.equal((await store.timeline(owner, project, 0)).project.latest, fifth.snapshot)
})
