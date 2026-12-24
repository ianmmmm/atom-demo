import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../../server/agent/guard.ts'
import { fullStack, profileIds } from '../../server/agent/profiles.ts'
import { samples } from '../../tests/execution-fixture.ts'
import { projectGeneration } from '../generation.ts'
import { createProjectApi } from '../api.ts'
import { ProjectService } from '../service.ts'
import { createTodo } from '../prompts.ts'
import {
  bookEdit,
  bookGoal,
  books,
  create,
  database,
  editBook,
  fakeEnv,
  firstBook,
  offlineService,
  unavailable,
} from './wire.ts'

const start = (goal: string) => ({ goal, revision: 0, baseId: null, projectId: null })

/** Wait on a registered request, without resubmitting it on timeout. */
async function submit(service: ProjectService, owner: string, command: object) {
  const requestId = randomUUID()
  let result = await service.submit(owner, { ...command, requestId })
  for (let i = 0; result.state === 'running' && i < 800; i++) {
    await wait(20)
    result = await service.store.lookup(owner, requestId)
  }
  assert.notEqual(result.state, 'running')
  const timeline = await service.store.timeline(owner, result.projectId, 0)
  return { ...result, ...timeline }
}

test('B1-05 • startup is opt-in, fail closed and independent of model identifiers', async () => {
  assert.equal(await projectGeneration({ ...fakeEnv, B1_GENERATION: undefined }), undefined)
  await assert.rejects(projectGeneration({ B1_GENERATION: 'enabled' }), /CONFIG/)
  await assert.rejects(
    projectGeneration({ ...fakeEnv, API_URL: 'http://provider.invalid/v1' }),
    /CONFIG/,
  )
  assert.equal((await projectGeneration({ ...fakeEnv, MODEL: 'atom-fixed-todo' }))!.mode, undefined)
  assert.equal((await projectGeneration({ B1_GENERATION: 'sample' }))!.mode, 'replay')
})

test('B1-05 • an old sample tab cannot initiate cloud work after a mode switch', async (t) => {
  const { db, store } = await database()
  t.after(() => db.close())
  const host = 'mode.test',
    origin = 'https://' + host
  const sample = createProjectApi(
    host,
    new ProjectService(store, await projectGeneration({ B1_GENERATION: 'sample' })),
  )
  const page = await sample.inject({
    url: '/api/b1/session',
    method: 'POST',
    headers: { host, origin },
    payload: {},
  })
  await sample.close()
  const cookie = String(page.headers['set-cookie']).split(';')[0]!
  const { service, requests } = await offlineService(store, [])
  const api = createProjectApi(host, service)
  t.after(async () => {
    await api.close()
  })
  const stale = await api.inject({
    url: '/api/b1/requests',
    method: 'POST',
    headers: { host, origin, cookie, 'x-atom-csrf': page.json().csrf },
    payload: { ...start(createTodo), requestId: randomUUID() },
  })
  assert.equal(stale.statusCode, 403)
  assert.equal(stale.json().error, 'CSRF')
  const fresh = await api.inject({
    url: '/api/b1/session',
    method: 'POST',
    headers: { host, origin, cookie },
    payload: {},
  })
  assert.deepEqual(Object.keys(fresh.json()).sort(), ['csrf', 'generation', 'sample'])
  assert.equal(fresh.json().sample, false)
  assert.equal(fresh.json().generation, true)
  assert.notEqual(fresh.json().csrf, page.json().csrf)
  assert.deepEqual(await store.list(digest(cookie.split('=')[1]!)), [])
  assert.equal(requests.length, 0)
})

test('B1-05 • synthetic HTTP responses cover three profiles, explicit choice and refusal', async (t) => {
  const { db, store } = await database()
  t.after(() => db.close())
  const owner = digest(await store.session())
  const native = create('static-js-v1', [
    { path: 'client/main.js', source: "document.querySelector('#root').textContent='Hello'" },
  ])
  const react = create('react-ts-v1', [
    {
      path: 'client/App.tsx',
      source:
        "import {useState} from 'react'; export default function App(){const [n,set]=useState(0);return <button onClick={()=>set(n+1)}>{n}</button>}",
    },
  ])
  const { service, requests } = await offlineService(store, [
    ...native,
    ...react,
    ...create(fullStack, samples.todo.files),
    ...react,
  ])
  t.after(() => service.close())
  for (const [goal, profile] of [
    ['做个欢迎页', 'static-js-v1'],
    ['做一个计数器', 'react-ts-v1'],
    [createTodo, fullStack],
    ['用纯前端和 React 做计数器', 'react-ts-v1'],
  ] as const) {
    const index = requests.length
    const result = await submit(service, owner, start(goal))
    assert.equal(result.state, 'saved')
    const saved = await store.snapshot(owner, result.projectId, result.project.latest!)
    assert.equal(saved.profile, profile)
    assert.equal(requests.length, index + 4)
    assert.deepEqual(requests[index]!.state.allowedProfiles, index === 12 ? [profile] : profileIds)
    if (profile === fullStack) assert.deepEqual(saved.candidate, samples.todo)
  }
  for (const r of requests) {
    assert.equal(r.url, fakeEnv.API_URL + '/responses')
    assert.equal(r.redirect, 'error')
    assert.equal(r.headers.get('authorization'), 'Bearer ' + fakeEnv.CD_API_KEY)
    assert.ok(!r.body.includes(fakeEnv.CD_API_KEY))
    const payload = JSON.parse(r.body)
    assert.equal(payload.model, fakeEnv.MODEL)
    assert.equal(payload.store, false)
    assert.equal(payload.parallel_tool_calls, false)
    assert.equal(payload.tool_choice, 'required')
    assert.deepEqual(
      payload.tools.map((tool: { name: string }) => tool.name),
      ['select_runtime', 'read_project', 'write_files', 'check_project', 'finish'],
    )
  }
  const blocked = await submit(service, owner, start('用 Python 做书单'))
  assert.equal(blocked.state, 'waiting')
  const refused = await submit(service, owner, {
    revision: 0,
    projectId: blocked.projectId,
    baseId: null,
    replyTo: blocked.runId,
    answer: '不接受替代',
  })
  assert.equal(refused.state, 'unsupported')
  assert.equal(refused.project.latest, null)
  assert.equal(requests.length, 16)
})

test('B1-05 • truncated response, blocked disclosure, upstream failure, retry and immutable book history', async (t) => {
  const { db, store } = await database()
  t.after(() => db.close())
  const owner = digest(await store.session())
  const { service, requests } = await offlineService(store, [
    () =>
      Response.json({
        id: 'cut',
        model: fakeEnv.MODEL,
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
        output: [],
      }),
    ...firstBook,
    () => Response.json({ text: fakeEnv.CD_API_KEY }),
    unavailable,
    ...editBook,
  ])
  t.after(() => service.close())
  const original = await submit(service, owner, start(bookGoal))
  assert.equal(original.state, 'saved')
  const projectId = original.projectId,
    baseId = original.project.latest!
  const first = await store.snapshot(owner, projectId, baseId)
  assert.equal(first.candidate.files.length, 5)
  assert.equal(JSON.parse(requests[1]!.body).input.length, 2)
  assert.match(requests[1]!.body, /OUTPUT_LIMIT/)
  assert.partialDeepStrictEqual(original.events.at(-1)!.payload, {
    origin: 'cloud',
    turns: 5,
    corrections: [{ turn: 1, issue: 'OUTPUT_LIMIT' }],
    snapshot: { bytes: books.reduce((n, f) => n + Buffer.byteLength(f.source), 0) },
  })
  const base = { projectId, baseId, revision: 1 }
  const leak = await submit(service, owner, { ...base, goal: bookEdit })
  assert.partialDeepStrictEqual(leak.events.at(-1)!.payload, {
    state: 'failed',
    reason: 'CREDENTIAL',
  })
  assert.equal(leak.project.latest, baseId)
  const failure = await submit(service, owner, { ...base, goal: bookEdit })
  assert.partialDeepStrictEqual(failure.events.at(-1)!.payload, {
    state: 'failed',
    reason: 'UPSTREAM_HTTP',
  })
  assert.equal(failure.project.latest, baseId)
  assert.equal(requests.length, 7)
  const edit = await submit(service, owner, { ...base, retryOf: failure.runId })
  assert.equal(edit.state, 'saved')
  assert.equal(requests.length, 11)
  assert.deepEqual(requests[7]!.state.allowedProfiles, [fullStack])
  assert.ok(requests[7]!.body.includes(bookGoal))
  assert.ok(!requests[7]!.body.includes('useState'))
  assert.ok(requests[8]!.body.includes('useState'))
  const next = await store.snapshot(owner, projectId, edit.project.latest!)
  assert.equal(next.parent, first.id)
  assert.deepEqual(
    next.changes.map((x) => x.path),
    ['client/App.tsx'],
  )
  const untouched = (s: typeof first) =>
    s.candidate.files.filter((f) => f.path !== 'client/App.tsx')
  assert.deepEqual(untouched(next), untouched(first))
  assert.deepEqual(await store.snapshot(owner, projectId, baseId), first)
  const transcript = JSON.stringify(edit.events)
  for (const text of [
    fakeEnv.CD_API_KEY,
    fakeEnv.API_URL,
    'private upstream failure',
    'useState',
    'Bearer ',
  ])
    assert.ok(!transcript.includes(text))
})
