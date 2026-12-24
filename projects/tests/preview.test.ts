import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../../server/agent/guard.ts'
import { database } from './wire.ts'
import { createProjectApi } from '../api.ts'
import { approved, Preview, reviewed } from '../preview.ts'
import { ProjectService } from '../service.ts'
import { sampleConfig } from '../sample.ts'
import { bookRevisions, createBook, createTodo, revisions } from '../prompts.ts'

test('B2-C2 • checked project drafts map exactly to four approved releases; reject forged sources, wrong owners and swapped bundles', async (t) => {
  const { db, store } = await database()
  const service = new ProjectService(store, sampleConfig(true))
  let calls = 0
  const preview = new Preview(async (url, options) => {
    calls++
    assert.equal(url, 'https://atom-b2-direct.onrender.com/open')
    assert.equal(options?.redirect, 'error')
    assert.deepEqual(JSON.parse(String(options?.body)), { sample: 'todo1' })
    assert.equal(new Headers(options?.headers).has('cookie'), false)
    return Response.json({
      sample: 'todo1',
      revision: 0,
      release: approved.todo1[0],
      client: 'changed',
      style: '',
    })
  })
  const host = 'preview.test',
    origin = 'https://' + host
  const api = createProjectApi(host, service, preview)
  t.after(async () => {
    await api.close()
    await db.close()
  })
  async function identity() {
    const r = await api.inject({
      url: '/api/b1/session',
      method: 'POST',
      headers: { host, origin },
      payload: {},
    })
    assert.equal(r.json().preview, true)
    const cookie = String(r.headers['set-cookie']).split(';')[0]!
    return { host, origin, cookie, 'x-atom-csrf': r.json().csrf }
  }
  const headers = await identity(),
    outsider = await identity()
  const owner = digest(headers.cookie.split('=')[1]!)
  async function submit(
    goal: string,
    projectId: string | null = null,
    baseId: string | null = null,
    revision = 0,
  ) {
    const requestId = randomUUID()
    let r = await service.submit(owner, { goal, requestId, projectId, baseId, revision })
    for (let i = 0; r.state === 'running' && i < 800; i++) {
      await wait(20)
      r = await store.lookup(owner, requestId)
    }
    const h = await store.timeline(owner, r.projectId, 0)
    assert.equal(r.state, 'saved', JSON.stringify(h.events.at(-1)?.payload))
    return {
      project: r.projectId,
      draft: await store.snapshot(owner, r.projectId, h.project.latest!),
    }
  }
  for (const [name, goal, edit, undo] of [
    ['todo', createTodo, revisions[0], revisions[2]],
    ['book', createBook, ...bookRevisions],
  ] as const) {
    const { project, draft } = await submit(goal)
    assert.equal(reviewed(draft), name + '1')
    const altered = structuredClone(draft)
    altered.candidate.files[0]!.source += ' '
    assert.throws(() => reviewed(altered), /NOT_REVIEWED/)
    const url = '/api/b1/projects/' + project + '/snapshots/' + draft.id + '/preview'
    const post = async (auth: typeof headers, payload: object) =>
      api.inject({ url, method: 'POST', headers: auth, payload })
    assert.equal((await post(outsider, {})).statusCode, 404)
    assert.equal((await post({ ...headers, 'x-atom-csrf': 'bad' }, {})).statusCode, 403)
    assert.equal((await post(headers, { sample: 'todo1' })).statusCode, 400)
    assert.equal(
      (await post(headers, { action: { type: 'list' }, revision: 0, binding: 'old' })).statusCode,
      409,
    )
    if (name === 'todo') assert.equal((await post(headers, {})).json().error, 'BAD_RELEASE')
    const next = await submit(edit, project, draft.id, 1)
    assert.equal(reviewed(next.draft), name + '2')
    const original = await submit(undo, project, next.draft.id, 2)
    assert.equal(reviewed(original.draft), name + '1')
    assert.notEqual(original.draft.id, draft.id)
    assert.deepEqual(await store.snapshot(owner, project, draft.id), draft)
  }
  assert.equal(calls, 1)
})
