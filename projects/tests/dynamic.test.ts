import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../../server/agent/guard.ts'
import { typeLocations } from '../../server/execution/direct/child.ts'
import { sources } from '../../validation/m2/b2c/source.ts'
import { Dynamic } from '../dynamic.ts'
import { ProjectService } from '../service.ts'
import { sampleConfig } from '../sample.ts'
import { createTodo } from '../prompts.ts'
import { database } from './wire.ts'

test('B3-02 • single claim, explicit hash, abort and redacted type locations', async () => {
  const bridge = new Dynamic(digest('operator'), async () => assert.fail('unreviewed execution'))
  const run = randomUUID(),
    header = 'Bearer operator',
    signal = new AbortController()
  const p = bridge.build(run, sources.todo1, signal.signal)
  assert.throws(() => bridge.exchange(undefined, { run }), /DENIED/)
  const job = bridge.exchange(header, { run })
  assert.ok('id' in job)
  assert.deepEqual(bridge.exchange(header, { run }), { waiting: true })
  assert.throws(() => bridge.exchange(header, { run, id: 'wrong', answer: 'bad' }), /STALE/)
  bridge.exchange(header, { run, id: job.id, answer: sources.todo2.inputHash })
  await assert.rejects(p, /NOT_APPROVED/)
  assert.throws(() => bridge.exchange(header, { run, id: job.id, answer: 'replay' }), /STALE/)
  const pending = bridge.model(run, 'payload', signal.signal)
  signal.abort()
  await assert.rejects(pending, /CANCELLED/)
  assert.deepEqual(bridge.exchange(header, { run }), { waiting: true })
  assert.equal(
    typeLocations(
      '/path/app.ts(2,2): error TS0001: secret\nclient/App.tsx(1,23): error TS2322: private',
    ),
    'client/App.tsx(1,23): error TS2322',
  )
})

test('B3-02 • synthetic provider and runner, failed gate, repair, atomic artifact and reopen', async (t) => {
  const { db, store } = await database(true)
  await db.exec(await readFile(new URL('../artifacts.sql', import.meta.url), 'utf8'))
  let builds = 0
  const bridge = new Dynamic(digest('operator'), async (path, raw) => {
    assert.equal(path, '/build')
    const { approvedHash: inputHash } = raw as { approvedHash: string }
    if (++builds <= 2) return { diagnostic: 'TYPECHECK client/App.tsx(1,2): error TS2322' }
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
  })
  const service = new ProjectService(store, bridge.config, bridge)
  t.after(async () => {
    await service.close()
    await db.close()
  })
  const model = sampleConfig(true).model
  const owner = digest(await store.session())
  const header = 'Bearer operator'
  for (const repair of [false, true]) {
    const r = await service.submit(owner, {
      projectId: null,
      requestId: randomUUID(),
      goal: createTodo,
      revision: 0,
      baseId: null,
    })
    const run = r.runId
    for (let i = 0; i < 500; i++) {
      const job = bridge.exchange(header, { run })
      if (job.waiting) {
        await wait(20)
        if ((await store.lookup(owner, r.requestId)).state !== 'running') break
        continue
      }
      if (!('kind' in job)) assert.fail()
      let answer: string
      if (job.kind === 'review') answer = job.source.inputHash
      else {
        const data = JSON.parse(await model.send(job.body, new AbortController().signal))
        data.model = bridge.config.model.model
        const state = JSON.parse(JSON.parse(job.body).input[0].content)
        if (repair && state.staticPassed && !state.buildPassed) {
          Object.assign(data.output[0], {
            name: 'write_files',
            arguments: JSON.stringify({
              baseRef: state.ref,
              changes: sources.todo2.files.map((f) => ({ op: 'put', ...f })),
            }),
          })
        }
        answer = JSON.stringify(data)
      }
      bridge.exchange(header, { run, id: job.id, answer })
    }
    assert.equal((await store.lookup(owner, r.requestId)).state, repair ? 'saved' : 'failed')
    const latest = (await store.timeline(owner, r.projectId, 0)).project.latest
    assert.equal(!!latest, repair)
    assert.equal((await db.query('select * from b3.artifacts')).rows.length, Number(repair))
    if (latest) {
      const reopened = new Dynamic(digest('other'), async () => assert.fail('must not rebuild'))
      const artifact = await store.transaction(owner, (c) =>
        reopened.resolve(c, r.projectId, sources.todo2),
      )
      assert.equal(
        (await artifact.runner.open('todo1')).client,
        Buffer.from('synthetic').toString('base64'),
      )
      await assert.rejects(
        store.transaction(owner, (c) => reopened.resolve(c, randomUUID(), sources.todo2)),
        /MISSING_ARTIFACT/,
      )
    }
  }
  assert.equal(builds, 3)
})
