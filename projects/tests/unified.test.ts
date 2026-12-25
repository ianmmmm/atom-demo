import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { fullStack, profileIds, type Profile } from '../../server/agent/profiles.ts'
import { candidate } from '../../server/execution/candidate.ts'
import { digest } from '../../server/agent/guard.ts'
import { auth, unifiedFixture } from './unified-fixture.ts'
import { createProjectApi } from '../api.ts'
import { rebaseDraft } from '../draft-data.ts'
import { Versions } from '../versions.ts'
import type { ProjectStore } from '../store.ts'
import type { Target } from '../submission.ts'

const submit = (target: Target) => ({
  projectId: null,
  baseId: null,
  revision: 0,
  requestId: randomUUID(),
  goal: '做一个计数工具',
  target,
})
async function expectState(store: ProjectStore, owner: string, id: string, expected: string) {
  for (let i = 0; i < 400; i++) {
    const project = (await store.list(owner)).find((p) => p.id === id)
    assert(project)
    if ((expected === 'review' ? project.phase : project.state) === expected) return
    if (project.state !== 'running') break
    await wait(20)
  }
  assert.fail(JSON.stringify(await store.timeline(owner, id, 0)))
}

test('Public studio accepts fresh sessions without sharing projects, queues or reviewer rights', async (t) => {
  const { db, store, service, reviewer, calls } = await unifiedFixture({ publicGeneration: true })
  const host = 'public.test'
  const api = createProjectApi(host, service, new Versions(store, reviewer))
  t.after(async () => {
    await api.close()
    await db.close()
  })
  const headers = { host, origin: 'https://' + host, 'content-type': 'application/json' }
  const visit = async () => {
    const session = await api.inject({
      method: 'POST',
      url: '/api/b1/session',
      headers,
      payload: {},
    })
    assert.equal(session.json().generation, true)
    const cookie = session.cookies[0]!
    return {
      ...headers,
      cookie: cookie.name + '=' + cookie.value,
      'x-atom-csrf': session.json().csrf,
    }
  }
  const a = await visit()
  const b = await visit()
  const send = (h: typeof a) =>
    api.inject({ method: 'POST', url: '/api/b1/requests', headers: h, payload: submit('browser') })
  assert.equal((await send({ ...a, 'x-atom-csrf': b['x-atom-csrf'] })).statusCode, 403)
  const result = await send(a)
  assert.equal(result.statusCode, 202)
  const { projectId, runId } = result.json()
  const owner = digest(a.cookie.split('=')[1]!)
  await expectState(store, owner, projectId, 'saved')
  assert.equal(calls.length, 4)
  assert.equal(
    (
      await api.inject({
        method: 'GET',
        url: '/api/b1/projects/' + projectId + '/events/0',
        headers: b,
      })
    ).statusCode,
    404,
  )
  assert.equal(
    (
      await api.inject({
        method: 'POST',
        url: '/api/operator',
        headers: b,
        payload: { run: runId },
      })
    ).statusCode,
    403,
  )
  assert.equal((await db.query('SELECT run FROM b35.jobs')).rows.length, 0)
  assert.equal((await db.query('SELECT run FROM atom_demo.jobs')).rows.length, 1)
  const other = await send(b)
  assert.equal(other.statusCode, 202)
  await expectState(store, digest(b.cookie.split('=')[1]!), other.json().projectId, 'saved')
  assert.equal((await store.list(owner)).length, 1)
})

test('B3-05-01 • review is durable, scoped and nonblocking, corrections and repair replay without repeat billing', async (t) => {
  const { db, store, service, worker, reviewer, owner, createWorker, calls, builds } =
    await unifiedFixture({ repair: true, correction: true })
  const host = 'studio.test'
  const api = createProjectApi(host, service, new Versions(store, reviewer))
  const next = createWorker()
  t.after(async () => {
    await api.close()
    await next.close()
    await db.close()
  })
  const review = async (payload: object, authorization = auth) =>
    api.inject({
      method: 'POST',
      url: '/api/operator',
      headers: {
        host,
        origin: 'https://' + host,
        authorization,
        'content-type': 'application/json',
      },
      payload,
    })
  const cmd = submit('fullstack')
  await assert.rejects(service.submit(digest(await store.session()), cmd), /NOT_PAIRED/)
  await assert.rejects(service.submit(owner, { ...cmd, target: 'bogus' }), /TARGET/)
  const r = await service.submit(owner, cmd)
  const run = r.runId
  await assert.rejects(service.submit(owner, { ...cmd, target: 'browser' }), /REQUEST_CONFLICT/)
  assert.equal((await service.submit(owner, cmd)).runId, run)
  await expectState(store, owner, r.projectId, 'review')
  assert.equal(calls.length, 4)
  assert.equal(builds.length, 0)
  const timeline = await store.timeline(owner, r.projectId, 0)
  assert.equal(timeline.project.target, 'fullstack')
  assert(!JSON.stringify(timeline).includes('server/api.ts'))
  assert.equal((await review({ run }, 'Bearer other')).statusCode, 403)
  const pending = (await review({ run })).json()
  assert.equal(candidate(pending.source.files).inputHash, pending.source.inputHash)
  const decision = { run, hash: pending.source.inputHash, turn: pending.turn, approved: true }
  assert.equal((await review({ ...decision, hash: 'wrong' })).statusCode, 409)
  assert.equal((await review({ ...decision, turn: 2 })).statusCode, 409)
  assert.equal((await review({ ...decision, files: [] })).statusCode, 400)
  const browser = await worker.submit(owner, submit('browser'))
  await expectState(store, owner, browser.projectId, 'saved')
  assert.equal(builds.length, 0)
  assert.equal(calls.length, 8)
  const snap = (await store.timeline(owner, browser.projectId, 0)).project.latest!
  const preview = new Versions(store, reviewer)
  const asset = await preview.request(
    owner,
    browser.projectId,
    await store.snapshot(owner, browser.projectId, snap),
    {},
  )
  assert('browserOnly' in asset && asset.browserOnly)
  await assert.rejects(
    worker.submit(owner, {
      ...submit('fullstack'),
      projectId: browser.projectId,
      baseId: snap,
      revision: 1,
    }),
  )
  assert.equal((await review(decision)).statusCode, 200)
  assert.equal((await review(decision)).statusCode, 409)
  await expectState(store, owner, r.projectId, 'review')
  assert.deepEqual(builds, [decision.hash])
  assert.equal(calls.length, 10)
  await worker.close()
  const changed = await next.review(auth, { run })
  assert(changed.source)
  assert.notEqual(changed.source.inputHash, decision.hash)
  await assert.rejects(next.review(auth, decision), /STALE/)
  await next.review(auth, {
    run,
    turn: changed.turn,
    hash: changed.source.inputHash,
    approved: true,
  })
  await expectState(store, owner, r.projectId, 'saved')
  assert.equal(calls.length, 11)
  assert.deepEqual(builds, [decision.hash, changed.source.inputHash])
  const updated = await store.timeline(owner, r.projectId, 0)
  assert.equal(updated.project.revision, 1)
  assert(!JSON.stringify(updated).includes('browserOnly'))
  assert.equal((await db.query("SELECT * FROM b35.jobs WHERE replies<>'[]'")).rows.length, 0)
  assert.equal((await db.query('SELECT * FROM b35.reviews WHERE files IS NOT NULL')).rows.length, 0)
})

test('B3-05-01 • rejected, cancelled and expired approvals cannot publish or invoke a runner', async (t) => {
  const { db, store, owner, worker, builds, calls } = await unifiedFixture()
  t.after(async () => {
    await worker.close()
    await db.close()
  })
  for (const path of ['reject', 'cancel', 'expire']) {
    const r = await worker.submit(owner, submit('fullstack'))
    await expectState(store, owner, r.projectId, 'review')
    const run = r.runId
    const pending = await worker.review(auth, { run })
    assert(pending.source)
    const decision = {
      run,
      turn: pending.turn,
      hash: pending.source.inputHash,
      approved: path !== 'reject',
    }
    if (path === 'reject') {
      await worker.review(auth, decision)
      await expectState(store, owner, r.projectId, 'failed')
      assert.match(JSON.stringify(await store.timeline(owner, r.projectId, 0)), /NOT_APPROVED/)
    } else if (path === 'cancel') {
      await store.stop(owner, run)
    } else {
      await db.query(
        "UPDATE b1.runs SET deadline=clock_timestamp()-interval '1 second' WHERE id=$1",
        [run],
      )
    }
    await assert.rejects(worker.review(auth, decision), /STALE/)
    assert.equal((await store.timeline(owner, r.projectId, 0)).project.latest, null)
  }
  assert.equal(builds.length, 0)
  assert.equal(calls.length, 9)
  await store.clearExpired()
  assert.equal((await db.query('SELECT * FROM b35.reviews WHERE files IS NOT NULL')).rows.length, 0)
  assert.equal((await db.query("SELECT * FROM b35.jobs WHERE replies<>'[]'")).rows.length, 0)
})

test('B3-05-02 • the same open goal permits three model choices, with separate build contracts and durable review', async (t) => {
  let chosen: Profile = 'static-js-v1'
  const { db, store, worker, owner, requests, builds, createWorker } = await unifiedFixture({
    choose: () => chosen,
  })
  const next = createWorker()
  t.after(async () => {
    await worker.close()
    await next.close()
    await db.close()
  })
  for (const profile of profileIds) {
    chosen = profile
    const start = requests.length
    const { projectId, runId: run } = await worker.submit(owner, submit('auto'))
    const server = profile === fullStack
    await expectState(store, owner, projectId, server ? 'review' : 'saved')
    assert.deepEqual(requests[start]!.allowed, profileIds)
    assert.match(requests[start]!.instructions, /智能选择/)
    assert.match(requests[start + 1]!.instructions, server ? /单集合应用/ : /仅运行纯前端/)
    for (const r of requests.slice(start + 1)) assert.deepEqual(r.allowed, [profile])
    assert.equal(builds.length, 0)
    if (server) {
      assert.equal(requests.length - start, 3)
      await worker.close()
      const pending = await store.timeline(owner, projectId, 0)
      assert.equal(pending.project.latest, null)
      assert.equal(pending.active?.profile, fullStack)
      const task = await next.review(auth, { run })
      assert(task.source)
      await next.review(auth, { run, turn: task.turn, hash: task.source.inputHash, approved: true })
      await expectState(store, owner, projectId, 'saved')
      assert.equal(builds.length, 1)
    }
    assert.equal(requests.length - start, 4)
    const { project } = await store.timeline(owner, projectId, 0)
    assert.equal(project.target, server ? 'fullstack' : 'browser')
    assert.equal((await store.list(owner)).find((p) => p.id === projectId)?.target, project.target)
    assert.equal((await store.snapshot(owner, projectId, project.latest!)).profile, profile)
  }
})

test('B3-05-02 • explicit constraints, failed selection, clarification and follow-up stay within the chosen profile', async (t) => {
  let chosen: Profile = fullStack
  const { db, store, worker, owner, requests, builds } = await unifiedFixture({
    choose: () => chosen,
  })
  t.after(async () => {
    await worker.close()
    await db.close()
  })
  const { projectId } = await worker.submit(owner, {
    ...submit('auto'),
    goal: '使用 React，不要后端',
  })
  await expectState(store, owner, projectId, 'failed')
  assert.deepEqual(
    requests.map((r) => r.allowed),
    [['react-ts-v1']],
  )
  assert.equal((await store.timeline(owner, projectId, 0)).project.target, 'auto')
  const base = { projectId, revision: 0, baseId: null }
  const question = await worker.submit(owner, {
    ...base,
    requestId: randomUUID(),
    goal: '用 Python 做待办',
  })
  await expectState(store, owner, projectId, 'waiting')
  assert.equal(requests.length, 1)
  chosen = 'react-ts-v1'
  await worker.submit(owner, {
    ...base,
    requestId: randomUUID(),
    replyTo: question.runId,
    answer: '使用 React + TypeScript',
  })
  await expectState(store, owner, projectId, 'saved')
  assert.equal(requests.length, 5)
  const project = (await store.timeline(owner, projectId, 0)).project
  const edit = {
    projectId,
    revision: 1,
    baseId: project.latest,
    requestId: randomUUID(),
    goal: '调整排版',
  }
  await assert.rejects(worker.submit(owner, { ...edit, target: 'fullstack' }))
  chosen = fullStack
  await worker.submit(owner, edit)
  await expectState(store, owner, projectId, 'saved')
  assert.equal(requests.length, 8)
  for (const r of requests) assert.deepEqual(r.allowed, ['react-ts-v1'])
  const edited = (await store.timeline(owner, projectId, 0)).project
  assert.equal(edited.revision, 2)
  await worker.submit(owner, {
    projectId,
    revision: 2,
    baseId: edited.latest,
    requestId: randomUUID(),
    goal: '改用 Node.js',
  })
  await expectState(store, owner, projectId, 'unsupported')
  assert.equal((await store.timeline(owner, projectId, 0)).project.latest, edited.latest)
  assert.equal(requests.length, 8)
  assert.equal(builds.length, 0)
})

test('B3-05-03 • managed example failure is repaired in-loop, without an operator or remote code execution', async (t) => {
  const { db, store, worker, owner, requests, builds, reviewer } = await unifiedFixture({
    managed: 'repair',
  })
  t.after(async () => {
    await worker.close()
    await db.close()
  })
  const { projectId, runId } = await worker.submit(owner, {
    ...submit('auto'),
    goal: '做一份书单，数据必须保存在云端',
  })
  await expectState(store, owner, projectId, 'saved')
  assert.match(requests[1]!.instructions, /atom:collection-v1/)
  assert.equal(requests.length, 6)
  assert.deepEqual(builds, [])
  assert.equal((await db.query('SELECT run FROM b35.reviews')).rows.length, 0)
  await assert.rejects(worker.review(auth, { run: runId }), /STALE/)
  const { project, events } = await store.timeline(owner, projectId, 0)
  assert.equal((events.at(-1)!.payload as { managed?: boolean }).managed, true)
  const draft = await store.snapshot(owner, projectId, project.latest!)
  const versions = new Versions(store, reviewer)
  const opened = await versions.request(owner, projectId, draft, {})
  assert('managed' in opened && opened.managed)
  assert('binding' in opened)
  const act = (action: object, revision = 0) =>
    versions.request(owner, projectId, draft, {
      binding: opened.binding,
      revision,
      operation: randomUUID(),
      action,
    })
  await act({ type: 'list' })
  await assert.rejects(act({ type: 'create', name: 'Bad', extra: true }))
  const added = await act({ type: 'create', name: 'Second' })
  assert('rows' in added && added.rows[0]?.name === 'Second')
  await assert.rejects(act({ type: 'create', name: 'Stale' }), /STALE_PREVIEW/)
  assert.equal(requests.length, 6)
})

test('B3-05-05 • draft data survives a new service instance, follows edits and stays separate until adoption', async (t) => {
  const { db, store, worker, owner, reviewer } = await unifiedFixture({ managed: 'direct' })
  t.after(async () => {
    await worker.close()
    await db.close()
  })
  const { projectId } = await worker.submit(owner, submit('fullstack'))
  await expectState(store, owner, projectId, 'saved')
  async function latest() {
    const { project } = await store.timeline(owner, projectId, 0)
    return store.snapshot(owner, projectId, project.latest!)
  }
  async function edit() {
    const { project } = await store.timeline(owner, projectId, 0)
    await worker.submit(owner, {
      projectId,
      baseId: project.latest,
      revision: project.revision,
      requestId: randomUUID(),
      goal: '更新标题',
    })
    await expectState(store, owner, projectId, 'saved')
    return latest()
  }
  async function open(draft: Awaited<ReturnType<typeof latest>>) {
    const versions = new Versions(store, reviewer)
    const post = (payload: object) => versions.request(owner, projectId, draft, payload)
    const initial = await post({})
    assert('binding' in initial)
    let revision = initial.revision
    const body = (input: object) => ({
      ...input,
      binding: initial.binding,
      operation: randomUUID(),
      revision,
    })
    const call = async (input: object) => {
      const response = await post(body(input))
      assert('rows' in response)
      revision = response.revision
      return response.rows.map((row) => row.name)
    }
    const names = await call({ action: { type: 'list' } })
    return {
      names,
      create: (name: string) => call({ action: { type: 'create', name } }),
      adopt: () => post(body({ promote: 'adoptWithData' })),
    }
  }
  const one = await latest()
  const first = await open(one),
    stale = await open(one)
  assert.deepEqual(await first.create('Pen'), ['Pen'])
  await assert.rejects(stale.create('Late'), /STALE_PREVIEW/)
  assert.deepEqual((await open(one)).names, ['Pen'])
  const two = await edit()
  await assert.rejects(first.create('Old'), /STALE_PREVIEW/)
  const second = await open(two)
  assert.deepEqual(second.names, ['Pen'])
  await second.adopt()
  const formal = await open(two)
  assert.deepEqual(formal.names, ['Pen'])
  const three = await edit()
  const third = await open(three)
  assert.deepEqual(await third.create('Pencil'), ['Pen', 'Pencil'])
  assert.deepEqual((await open(two)).names, ['Pen'])
  assert.deepEqual(await formal.create('Ink'), ['Pen', 'Ink'])
  await assert.rejects(third.adopt(), /STALE_PREVIEW/)
  const rebased = await open(three)
  assert.deepEqual(rebased.names, ['Pen', 'Ink', 'Pencil'])
  await rebased.adopt()
  assert.deepEqual((await open(three)).names, ['Pen', 'Ink', 'Pencil'])
})

test('B3-05-05 • a live edit of the same field blocks transfer, unrelated fields survive', () => {
  const before = { id: 'row', count: 3, name: 'Pen' }
  const saved = { baseline: [before], records: [{ ...before, count: 5 }], revision: 1 }
  assert.equal(rebaseDraft(saved, [{ ...before, count: 4 }]).conflict, true)
  assert.deepEqual(rebaseDraft(saved, [{ ...before, name: 'Pencil' }]).records, [
    { ...before, name: 'Pencil', count: 5 },
  ])
})

test('M3 • same-base retry and follow-up see safe project history across worker restarts', async (t) => {
  const { db, store, worker, owner, requests, createWorker } = await unifiedFixture({
    rejectedWrites: 4,
    choose: () => 'react-ts-v1',
  })
  const next = createWorker()
  t.after(async () => {
    await worker.close()
    await next.close()
    await db.close()
  })
  const goal = '使用 React 做一个圣诞小游戏'
  const first = await worker.submit(owner, { ...submit('auto'), goal })
  const projectId = first.projectId
  await expectState(store, owner, projectId, 'failed')
  await worker.close()
  const initial = await store.timeline(owner, projectId, 0)
  assert.equal(initial.project.latest, null)
  assert(!JSON.stringify(initial).includes('rejected-canary'))
  assert.equal(requests.length, 3)
  const prior = { projectId, baseId: null, revision: 0 }
  const button = await next.submit(owner, {
    ...prior,
    requestId: randomUUID(),
    retryOf: first.runId,
  })
  await expectState(store, owner, projectId, 'failed')
  const input = requests[3]!.input
  assert.equal(input.goal, goal)
  assert.equal(input.recentAttempts?.[0]?.failure?.code, 'IMPORT_DENIED')
  assert(!JSON.stringify(input).includes('rejected-canary'))
  const follow = '不用第三方库，再试一次'
  await next.submit(owner, { ...prior, requestId: randomUUID(), goal: follow })
  await expectState(store, owner, projectId, 'saved')
  const savedInput = requests[6]!.input
  assert.equal(savedInput.goal, follow)
  assert.equal(savedInput.recentAttempts?.length, 1)
  assert.equal(savedInput.recentAttempts?.[0]?.goal, goal)
  assert.equal(savedInput.recentAttempts?.[0]?.failure?.tool, 'write_files')
  assert(!JSON.stringify(savedInput).includes('rejected-canary'))
  const created = await store.timeline(owner, projectId, 0)
  assert(created.project.latest)
  const latest = { projectId, baseId: created.project.latest, revision: 1 }
  await assert.rejects(
    next.submit(owner, { ...latest, requestId: randomUUID(), retryOf: button.runId }),
    /RETRY/,
  )
  const start = requests.length
  await next.submit(owner, { ...latest, requestId: randomUUID(), goal: '换个标题' })
  await expectState(store, owner, projectId, 'saved')
  assert.equal(requests[start]!.input.recentAttempts, undefined)
  const other = requests.length
  const fresh = await next.submit(owner, submit('browser'))
  await expectState(store, owner, fresh.projectId, 'saved')
  assert.equal(requests[other]!.input.recentAttempts, undefined)
})
