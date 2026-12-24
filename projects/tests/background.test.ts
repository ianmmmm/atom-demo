import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { database, create, fakeEnv } from './wire.ts'
import { response } from '../../tests/agent-fixture.ts'
import { hostedAgent } from '../../server/cloud.ts'
import { digest } from '../../server/agent/guard.ts'
import { Background, browserId } from '../background.ts'
import { Versions } from '../versions.ts'
import { bundleFrontend } from '../frontend.ts'

const command = () => ({
  goal: '做一个 React 计数器',
  projectId: null,
  revision: 0,
  baseId: null,
  requestId: randomUUID(),
})
const steps = create('react-ts-v1', [
  {
    path: 'client/App.tsx',
    source: "import './theme.css'; export default function App(){return <p>Ready</p>}",
  },
  { path: 'client/theme.css', source: 'p{color:blue}' },
])

test('B3-04 • authenticated asynchronous submission, durable replay after a write, cancellation and version binding', async (t) => {
  const { db, store } = await database('background')
  const owner = digest(await store.session())
  const other = digest(await store.session())
  const code = browserId(owner)
  let calls = 0
  let pause = false
  const config = hostedAgent(fakeEnv, async (_url, options) => {
    const n = calls++
    if (pause) await delay(150)
    const state = JSON.parse(JSON.parse(String(options?.body)).input[0].content)
    const reply = steps[n % 4]!(state)
    assert(!(reply instanceof Response))
    return Response.json(response(reply[0], reply[1], n))
  })
  const worker = new Background(store, config, code)
  t.after(async () => {
    await worker.close()
    await db.close()
  })
  assert(!new Background(store, undefined, code).allowed(owner))
  await assert.rejects(worker.submit(other, command()), { code: 'NOT_PAIRED' })
  const cmd = command()
  const receipt = await worker.submit(owner, cmd)
  assert.equal((await worker.submit(owner, cmd)).runId, receipt.runId)
  const project = receipt.projectId
  for (let i = 0; i < 240; i++) {
    if ((await store.lookup(owner, cmd.requestId)).state !== 'running') break
    await delay(25)
  }
  const timeline = await store.timeline(owner, project, 0)
  assert.equal(
    (await store.lookup(owner, cmd.requestId)).state,
    'saved',
    JSON.stringify(timeline.events),
  )
  assert.equal(calls, 4)
  const draft = await store.snapshot(owner, project, timeline.project.latest!)
  await assert.rejects(store.snapshot(other, project, draft.id), { code: 'NOT_FOUND' })
  const preview = new Versions(store, 'browser')
  const asset = await preview.request(owner, project, draft, {})
  assert('binding' in asset && 'browserOnly' in asset && asset.browserOnly)
  assert.match(asset.style, /color:(blue|#00f)/)
  const params = { binding: asset.binding, revision: 0, operation: randomUUID() }
  await assert.rejects(
    preview.request(owner, project, draft, { ...params, action: { type: 'list' } }),
    { code: 'DENIED' },
  )
  const adopted = await preview.request(owner, project, draft, { ...params, promote: 'adopt' })
  assert('version' in adopted && adopted.version === 1)
  const again = await new Versions(store, 'browser').request(owner, project, draft, {})
  assert('mode' in again && again.mode === 'current')
  assert.equal(calls, 4)
  // Stop the first worker during static validation, after the write decision is durable.
  const first = new Background(store, config, code)
  const another = await first.submit(owner, command())
  for (let i = 0; i < 200; i++) {
    const { active } = await store.timeline(owner, another.projectId, 0)
    if (active && 'phase' in active && active.phase === 'write_files') break
    await delay(10)
  }
  await first.close()
  assert.equal(calls, 6)
  assert.equal((await store.lookup(owner, another.requestId)).state, 'running')
  await worker.drain()
  const resumed = await store.lookup(owner, another.requestId)
  assert.equal(resumed.state, 'saved')
  assert.equal(calls, 8)
  const unknown = await store.accept(owner, command(), () => ({ id: randomUUID() }))
  await db.query('UPDATE b34.jobs SET inflight=true WHERE run=$1', [unknown.receipt.runId])
  await worker.drain()
  assert.equal((await store.lookup(owner, unknown.receipt.requestId)).state, 'interrupted')
  assert.equal(calls, 8)
  pause = true
  const pending = await worker.submit(owner, command())
  for (let i = 0; i < 60 && calls === 8; i++) await delay(10)
  assert.equal(calls, 9)
  assert.equal(await store.claim(), undefined)
  const active = (await store.timeline(owner, pending.projectId, 0)).active
  assert(active && 'phase' in active && active.phase === 'model')
  await store.stop(owner, pending.runId)
  await delay(210)
  assert.equal((await store.lookup(owner, pending.requestId)).state, 'cancelled')
  assert.equal(calls, 9)
})
test('B3-04 • static compilation refuses host files and server imports', async () => {
  const compile = (source: string) => {
    const files = [{ path: 'client/main.js', source }]
    return bundleFrontend(
      { files, inputHash: digest(JSON.stringify(['static-js-v1', files])) },
      new AbortController().signal,
    )
  }
  assert.match((await compile('document.getElementById("root").textContent="ready"')).js, /ready/)
  await assert.rejects(compile('import fs from "node:fs"'))
  await assert.rejects(compile('import "../../package.json"'))
})
