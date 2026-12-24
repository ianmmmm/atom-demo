import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { Pool } from 'pg'
import { createProjectApi } from '../api.ts'
import { ProjectStore } from '../store.ts'
import { ProjectService } from '../service.ts'
import { postgres, type Database } from '../db.ts'
import { digest } from '../../server/agent/guard.ts'
import { Run } from '../../server/agent/runtime.ts'
import { Budget } from '../../server/agent/budget.ts'
import type { Model } from '../../server/agent/model.ts'
import { response } from '../../tests/agent-fixture.ts'

// Optional real PostgreSQL requires a dedicated empty database. Never touch the service URL.
const url = process.env.B1_EMPTY_TEST_DATABASE_URL
const pool = url ? new Pool({ connectionString: url }) : undefined
const engine = pool ? undefined : new PGlite()
const db: Database = pool
  ? postgres(pool)
  : { transaction: (work) => engine!.transaction((tx) => work(tx)) }
const store = new ProjectStore(db)
before(async () => {
  const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8')
  if (pool) {
    assert.equal(
      (await pool.query("select to_regnamespace('b1') as existing")).rows[0].existing,
      null,
    )
    await pool.query(sql)
  } else await engine!.exec(sql)
})
after(async () => {
  await pool?.end()
  await engine?.close()
})

type State = { ref: string | null; profile: string | null; files: unknown[] }
type Step = (state: State) => [string, object]
const select: Step = () => ['select_runtime', { profile: 'static-js-v1', reason: '简单交互' }]
const write =
  (source: string, first = false): Step =>
  (s) => [
    'write_files',
    {
      baseRef: s.ref,
      changes: [
        { op: 'put', path: 'client/main.js', source },
        ...(first ? [{ op: 'put', path: 'client/style.css', source: 'main {color: teal}' }] : []),
      ],
    },
  ]
const check: Step = (s) => ['check_project', { ref: s.ref }]
const finish: Step = (s) => [
  'finish',
  { outcome: 'draft', ref: s.ref, reason: null, message: null },
]
const first = [select, write("import './style.css'; const title='first'", true), check, finish]
const next = [write("import './style.css'; const title='second'"), check, finish]
const start = (goal = '创建计数器') => ({
  requestId: randomUUID(),
  projectId: null,
  revision: 0,
  baseId: null,
  goal,
})
const author = async () => digest(await store.session())
function provider(steps: Step[]) {
  const requests: string[] = []
  const model: Model = {
    model: 'offline',
    async send(body) {
      const n = requests.push(body)
      const s = JSON.parse(JSON.parse(body).input[0].content)
      const [tool, args] = steps[n - 1]!(s)
      return JSON.stringify(response(tool, args, n))
    },
  }
  return { model, requests }
}
function prepare(model: Model) {
  return ((task, input, base) =>
    new Run(
      task,
      'test',
      input,
      {
        model,
        now: Date.now,
        permitted: () => true,
        budget: new Budget('user-controlled'),
        context: { budget: 65536 },
      },
      { base },
    )) satisfies Parameters<ProjectStore['accept']>[2]
}
async function ready(run: Run) {
  await run.start()
  await run.finished
  assert.ok(run.projectDraft, JSON.stringify(run.status()))
}
async function completed(owner: string, request: string) {
  for (let n = 0; n < 1000; n++) {
    const r = await store.lookup(owner, request)
    if (r.state !== 'running') return r
    await wait(15)
  }
  throw new Error('receipt timeout')
}
const service = (model: Model) =>
  new ProjectService(store, { model, limits: 'user-controlled', context: { budget: 65536 } })

test('B1-03 • acceptance, lost receipt replay, reopen and edit preserve old drafts and blobs', async () => {
  const owner = await author()
  const fake = provider([...first, ...next])
  const app = service(fake.model)
  const cmd = start()
  const [a, b] = await Promise.all([app.submit(owner, cmd), app.submit(owner, cmd)])
  assert.equal(a.runId, b.runId)
  assert.equal((await completed(owner, cmd.requestId)).state, 'saved')
  assert.equal(fake.requests.length, 4)
  await app.close()
  const reopened = service(fake.model)
  const [project] = await store.list(owner)
  assert.equal(project!.revision, 1)
  const old = await store.snapshot(owner, a.projectId, project!.latest!)
  assert.equal(old.profile, 'static-js-v1')
  const edit = {
    requestId: randomUUID(),
    projectId: a.projectId,
    revision: 1,
    baseId: old.id,
    goal: '修改标题',
  }
  await reopened.submit(owner, edit)
  assert.equal((await completed(owner, edit.requestId)).state, 'saved')
  assert.equal(fake.requests.length, 7)
  assert.match(fake.requests[4]!, /创建计数器/)
  assert.ok(!fake.requests[4]!.includes('first'))
  const timeline = await store.timeline(owner, a.projectId, 0)
  assert.equal(timeline.project.revision, 2)
  assert.equal(timeline.active, null)
  assert.deepEqual(
    timeline.events.map((e) => e.seq),
    [1, 2, 3, 4],
  )
  assert.equal((await store.timeline(owner, a.projectId, 2)).cursor, 4)
  assert.equal((await store.timeline(owner, a.projectId, 4)).events.length, 0)
  assert.ok(!JSON.stringify(timeline).includes('const title'))
  const latest = await store.snapshot(owner, a.projectId, timeline.project.latest!)
  assert.equal(latest.parent, old.id)
  assert.equal(latest.changes.length, 1)
  assert.match(latest.candidate.files[0]!.source, /second/)
  assert.deepEqual(await store.snapshot(owner, a.projectId, old.id), old)
  assert.equal(
    (
      await db.transaction((c) =>
        c.query('SELECT count(*)::int AS n FROM b1.blobs WHERE project=$1', [a.projectId]),
      )
    ).rows[0]!.n,
    3,
  )
  assert.equal((await reopened.submit(owner, cmd)).runId, a.runId)
  await assert.rejects(reopened.submit(owner, { ...cmd, goal: 'different' }), /REQUEST_CONFLICT/)
  await assert.rejects(reopened.submit(owner, { ...edit, requestId: randomUUID() }), /STALE_BASE/)
  assert.equal((await reopened.cancel(owner, a.runId)).state, 'saved')
  assert.equal(fake.requests.length, 7)
  await reopened.close()
})

test('B1-03 • single-use platform clarification survives a service restart and isolates owners', async () => {
  const owner = await author(),
    other = await author()
  const fake = provider(first)
  const app = service(fake.model)
  const cmd = start('用 Python 写待办')
  const a = await app.submit(owner, cmd)
  assert.equal((await completed(owner, cmd.requestId)).state, 'waiting')
  assert.equal(fake.requests.length, 0)
  await app.close()
  const next = service(fake.model)
  const reply = {
    projectId: a.projectId,
    revision: 0,
    baseId: null,
    replyTo: a.runId,
    answer: '使用原生 JavaScript',
  }
  await assert.rejects(next.submit(other, { requestId: randomUUID(), ...reply }), /NOT_FOUND/)
  await assert.rejects(
    next.submit(owner, { requestId: randomUUID(), ...reply, question: 'forged' }),
    /INVALID/,
  )
  await assert.rejects(store.lookup(other, cmd.requestId), /NOT_FOUND/)
  await assert.rejects(store.timeline(other, a.projectId, 0), /NOT_FOUND/)
  await assert.rejects(next.cancel(other, a.runId), /NOT_FOUND/)
  const attempts = await Promise.allSettled(
    [1, 2].map(() => next.submit(owner, { requestId: randomUUID(), ...reply })),
  )
  const wins = attempts.filter((x) => x.status === 'fulfilled')
  assert.equal(wins.length, 1)
  const win = wins[0]!.value
  assert.equal(a.taskId, win.taskId)
  assert.equal((await completed(owner, win.requestId)).state, 'saved')
  assert.equal(fake.requests.length, 4)
  const t = await store.timeline(owner, a.projectId, 0)
  assert.equal(t.events.length, 4)
  const id = t.project.latest!
  await assert.rejects(store.snapshot(other, a.projectId, id), /NOT_FOUND/)
  assert.deepEqual(await store.list(other), [])
  const saved = await store.snapshot(owner, a.projectId, id)
  assert.match(saved.materials[1]!.text, /使用原生 JavaScript/)
  await next.close()
})

test('B1-03 • racing tabs, user cancellation and a late result from another instance', async () => {
  const owner = await author()
  const fake = provider(first)
  const cmd = start()
  const pending = await store.accept(owner, cmd, prepare(fake.model))
  const id = pending.receipt.projectId
  await ready(pending.run!)
  const second = new ProjectStore(db)
  const blocked = await second.stop(owner, pending.run!.id)
  assert.equal(blocked.state, 'cancelled')
  const edit = { ...cmd, projectId: id }
  const attempts = await Promise.allSettled(
    [store, second].map((s) =>
      s.accept(owner, { ...edit, requestId: randomUUID() }, prepare(fake.model)),
    ),
  )
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1)
  assert.match(String(attempts.find((x) => x.status === 'rejected')!.reason), /BUSY/)
  assert.equal((await store.complete(owner, pending.run!)).state, 'cancelled')
  const view = await store.timeline(owner, id, 0)
  assert.equal(view.project.revision, 0)
  assert.ok(view.active)
  assert.notEqual(view.active.runId, pending.run!.id)
  assert.equal(fake.requests.length, 4)
})

test('B1-03 • recovered lease blocks an orphan, explicit retry links the task without auto-dispatch', async () => {
  const owner = await author(),
    fake = provider(first)
  const cmd = start()
  const old = await store.accept(owner, cmd, prepare(fake.model))
  const id = old.receipt.projectId
  await ready(old.run!)
  await db.transaction((c) =>
    c.query("UPDATE b1.runs SET deadline=clock_timestamp()-interval '1 second' WHERE id=$1", [
      old.receipt.runId,
    ]),
  )
  const rebooted = new ProjectStore(db)
  const view = await rebooted.timeline(owner, id, 0)
  assert.equal(view.active, null)
  assert.equal((await rebooted.lookup(owner, cmd.requestId)).state, 'interrupted')
  assert.equal((await store.complete(owner, old.run!)).state, 'interrupted')
  const replay = await rebooted.accept(owner, cmd, prepare(fake.model))
  assert.equal(replay.run, undefined)
  const retry = await rebooted.accept(
    owner,
    { projectId: id, baseId: null, revision: 0, retryOf: old.run!.id, requestId: randomUUID() },
    prepare(fake.model),
  )
  assert.equal(retry.run!.task.retryOf, old.receipt.taskId)
  assert.notEqual(retry.receipt.taskId, old.receipt.taskId)
  assert.equal(fake.requests.length, 4)
})

test('B1-03 • transaction interruption rolls back registration or the entire draft handoff', async () => {
  const owner = await author(),
    fake = provider(first)
  const cmd = start()
  const broken = new ProjectStore({
    transaction: (work) =>
      db.transaction(async (c) => {
        await work(c)
        throw new Error('TRANSACTION_ABORT')
      }),
  })
  await assert.rejects(broken.accept(owner, cmd, prepare(fake.model)), /TRANSACTION_ABORT/)
  assert.deepEqual(await store.list(owner), [])
  assert.equal(fake.requests.length, 0)
  const { run, receipt } = await store.accept(owner, cmd, prepare(fake.model))
  await ready(run!)
  await assert.rejects(broken.complete(owner, run!), /TRANSACTION_ABORT/)
  const view = await store.timeline(owner, receipt.projectId, 0)
  assert.equal(view.events.length, 1)
  assert.equal(view.project.revision, 0)
  assert.equal(view.active?.state, 'running')
  const rows = await db.transaction((c) =>
    c.query('SELECT hash FROM b1.blobs WHERE project=$1', [receipt.projectId]),
  )
  assert.equal(rows.rows.length, 0)
  assert.equal((await store.complete(owner, run!)).state, 'saved')
  assert.equal((await store.complete(owner, run!)).state, 'saved')
  assert.equal((await store.timeline(owner, receipt.projectId, 0)).events.length, 2)
})

test('B1-03 • HTTP session persists across instances, rejects forged authority and never stores a credential', async () => {
  const fake = provider([])
  const host = 'projects.test',
    origin = 'https://' + host
  const app = createProjectApi(host, service(fake.model))
  const session = await app.inject({
    url: '/api/b1/session',
    method: 'POST',
    headers: { host, origin },
    payload: {},
  })
  assert.equal(session.statusCode, 200, session.body)
  const header = String(session.headers['set-cookie'])
  assert.match(header, /Secure; HttpOnly; SameSite=Strict/)
  const cookie = header.split(';')[0]!
  const headers = { host, origin, cookie, 'x-atom-csrf': session.json().csrf }
  const url = '/api/b1/requests'
  for (const [data, expected] of [
    [{ ...start(), owner: 'injected' }, 400],
    [start('token=sk-123456789abcdefgh'), 400],
  ] as const) {
    const bad = await app.inject({ url, method: 'POST', headers, payload: data })
    assert.equal(bad.statusCode, expected)
  }
  for (const h of [
    { ...headers, origin: 'https://other.test' },
    { ...headers, 'x-atom-csrf': 'invalid' },
  ]) {
    assert.equal(
      (await app.inject({ url, method: 'POST', headers: h, payload: start() })).statusCode,
      403,
    )
  }
  const response = await app.inject({
    url,
    method: 'POST',
    headers,
    payload: start('使用 Java 做笔记'),
  })
  assert.equal(response.statusCode, 202, response.body)
  const r = response.json()
  await completed(digest(cookie.split('=')[1]!), r.requestId)
  await app.close()
  const reopened = createProjectApi(host, new ProjectService(store))
  const history = await reopened.inject({ url: '/api/b1/projects', headers })
  assert.equal(history.json().length, 1)
  assert.equal(history.json()[0].id, r.projectId)
  const events = await reopened.inject({
    url: '/api/b1/projects/' + r.projectId + '/events/0',
    headers,
  })
  assert.equal(events.json().active.state, 'waiting')
  const refreshed = await reopened.inject({
    url: '/api/b1/session',
    method: 'POST',
    headers,
    payload: {},
  })
  assert.equal(refreshed.json().generation, false)
  assert.notEqual(refreshed.json().csrf, headers['x-atom-csrf'])
  const result = await reopened.inject({
    url: '/api/b1/runs/' + r.runId + '/cancel',
    method: 'POST',
    headers: { ...headers, 'x-atom-csrf': refreshed.json().csrf },
    payload: {},
  })
  assert.equal(result.json().state, 'cancelled')
  assert.equal(fake.requests.length, 0)
  await reopened.close()
})

test('B1-03 • ambiguous COMMIT never erases a saved result or a pending question', async () => {
  const owner = await author()
  const fake = provider(first)
  let loseDelivery = false
  const uncertain = new ProjectStore({
    transaction: async (work) => {
      const result = await db.transaction(work)
      if (loseDelivery) {
        loseDelivery = false
        throw new Error('ACK_LOST')
      }
      return result
    },
  })
  const initial = start()
  const { run } = await uncertain.accept(owner, initial, prepare(fake.model))
  await ready(run!)
  loseDelivery = true
  await assert.rejects(uncertain.complete(owner, run!), /ACK_LOST/)
  assert.equal((await uncertain.stop(owner, run!.id, 'interrupted')).state, 'saved')
  const receipt = await uncertain.accept(owner, initial, prepare(fake.model))
  assert.equal(receipt.run, undefined)
  assert.equal(receipt.receipt.state, 'saved')
  const question = await uncertain.accept(owner, start('请用 Python 做日历'), prepare(fake.model))
  await question.run!.start()
  await question.run!.finished
  loseDelivery = true
  await assert.rejects(uncertain.complete(owner, question.run!), /ACK_LOST/)
  assert.equal((await uncertain.stop(owner, question.run!.id, 'interrupted')).state, 'waiting')
  assert.equal(fake.requests.length, 4)
})

test('B1-03 • cancellation aborts an in-flight provider request and drops its response', async () => {
  const owner = await author()
  let notify!: (signal: AbortSignal) => void
  const entered = new Promise<AbortSignal>((resolve) => {
    notify = resolve
  })
  let deliver!: (body: string) => void
  const result = new Promise<string>((resolve) => {
    deliver = resolve
  })
  const app = service({
    model: 'offline',
    async send(_body, signal) {
      notify(signal)
      return result
    },
  })
  const cmd = start()
  const r = await app.submit(owner, cmd)
  const signal = await entered
  assert.equal((await app.cancel(owner, r.runId)).state, 'cancelled')
  assert.ok(signal.aborted)
  deliver(
    JSON.stringify(response('select_runtime', { profile: 'static-js-v1', reason: 'late' }, 1)),
  )
  await app.close()
  const view = await store.timeline(owner, r.projectId, 0)
  assert.equal(view.events.length, 2)
  assert.equal(view.active, null)
  assert.equal(view.project.revision, 0)
})

test('B1-03 • failed edit does not replace a usable draft or become a requirement', async () => {
  const owner = await author()
  const fake = provider([
    ...first,
    () => ['select_runtime', { profile: 'react-ts-v1', reason: 'switch' }],
    ...next,
  ])
  const app = service(fake.model)
  const cmd = start()
  const r = await app.submit(owner, cmd)
  assert.equal((await completed(owner, cmd.requestId)).state, 'saved')
  const { project } = await store.timeline(owner, r.projectId, 0)
  const edit = { projectId: r.projectId, revision: 1, baseId: project.latest }
  const failed = await app.submit(owner, {
    ...edit,
    requestId: randomUUID(),
    goal: 'forbidden-change',
  })
  assert.equal((await completed(owner, failed.requestId)).state, 'failed')
  const view = await store.timeline(owner, r.projectId, 0)
  assert.equal(view.project.latest, project.latest)
  assert.equal(view.project.revision, 1)
  const accepted = await app.submit(owner, { ...edit, requestId: randomUUID(), goal: '新标题' })
  assert.equal((await completed(owner, accepted.requestId)).state, 'saved')
  assert.ok(!fake.requests[5]!.includes('forbidden-change'))
  assert.equal((await store.timeline(owner, r.projectId, 0)).project.revision, 2)
  await app.close()
})

test('B1-03 • expired anonymous identity cannot commit, cancel, read or reclaim by URL', async () => {
  const token = await store.session()
  const owner = digest(token),
    fake = provider(first)
  const cmd = start()
  const { run, receipt } = await store.accept(owner, cmd, prepare(fake.model))
  await ready(run!)
  await db.transaction((c) =>
    c.query("UPDATE b1.owners SET expires=clock_timestamp()-interval '1 second' WHERE id=$1", [
      owner,
    ]),
  )
  await assert.rejects(store.complete(owner, run!), /SESSION/)
  await assert.rejects(store.stop(owner, run!.id), /SESSION/)
  await assert.rejects(store.timeline(owner, receipt.projectId, 0), /SESSION/)
  const replacement = digest(await store.session(token))
  assert.notEqual(replacement, owner)
  await assert.rejects(store.timeline(replacement, receipt.projectId, 0), /NOT_FOUND/)
})

test(
  'B1-03 • a cold database restart reopens a durable snapshot without a model',
  { skip: !!pool },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'atom-b1-test-'))
    let database = new PGlite(directory)
    t.after(async () => {
      await database.close()
      await rm(directory, { recursive: true, force: true })
    })
    await database.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'))
    const open = () =>
      new ProjectStore({ transaction: (work) => database.transaction((tx) => work(tx)) })
    const initial = open()
    const token = await initial.session(),
      owner = digest(token)
    const fake = provider(first)
    const cmd = start()
    const { receipt, run } = await initial.accept(owner, cmd, prepare(fake.model))
    await ready(run!)
    await initial.complete(owner, run!)
    await database.close()
    database = new PGlite(directory)
    const restored = open()
    assert.equal(await restored.session(token), token)
    assert.equal((await restored.lookup(owner, cmd.requestId)).state, 'saved')
    const timeline = await restored.timeline(owner, receipt.projectId, 0)
    const snapshot = await restored.snapshot(owner, receipt.projectId, timeline.project.latest!)
    assert.deepEqual(snapshot.candidate, run!.projectDraft!.candidate)
    assert.equal(timeline.events.length, 2)
    assert.equal(fake.requests.length, 4)
  },
)
