import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { digest } from '../server/agent/guard.ts'
import { candidate, TEMPLATE, templateSpec, type Candidate } from '../server/execution/candidate.ts'
import { Checks, type Request, type Runner } from '../server/execution/checks.ts'
import { samples, diagnostics } from './execution-fixture.ts'

const original = samples.todo
const scope = { projectId: 'project', versionId: 'v3', owner: 'alice' }
function request(): Request {
  return {
    projectId: scope.projectId,
    versionId: scope.versionId,
    checkId: randomUUID(),
    inputHash: original.inputHash,
    template: TEMPLATE,
    deadline: Date.now() + 60_000,
  }
}
function fixture(run: Runner, clock = Date.now) {
  let current: Candidate | undefined = original
  const checks = new Checks(
    (owner, project, version) =>
      owner === scope.owner && project === scope.projectId && version === scope.versionId
        ? current
        : undefined,
    run,
    clock,
  )
  return {
    checks,
    change: (v?: Candidate) => {
      current = v
    },
  }
}
const pass = (r: Request) => ({
  ...r,
  status: 'passed',
  clientHash: digest('web'),
  serverHash: digest('api'),
  stages: ['compile', 'runtime', 'mount', 'interaction'],
})

test('A1 • template package versions match the platform lock', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  for (const [name, version] of Object.entries(templateSpec.packages))
    assert.equal(lock.packages['node_modules/' + name].version, version, name)
})

test('A1 • five distinct snapshots, only the compile fixture fails static type checking', () => {
  assert.equal(new Set(Object.values(samples).map((s) => s.inputHash)).size, 5)
  const errors = diagnostics()
  assert.deepEqual(errors, { todo: [], compile: [2322], runtime: [], mount: [], interaction: [] })
})

test('A1 • byte-exact order-independent input, immutable copies and bounded sources', () => {
  const files = structuredClone([...original.files]).reverse()
  const copy = candidate(files)
  assert.equal(copy.inputHash, original.inputHash)
  const first = files[0]!
  files[0] = { ...first, source: first.source + '\r\n' }
  assert.notEqual(candidate(files).inputHash, copy.inputHash)
  assert.deepEqual(copy, original)
  assert.ok(Object.isFrozen(copy.files) && Object.isFrozen(copy.files[0]))
  for (const bad of [
    [],
    files.slice(0, 1),
    [...files, first],
    [...files, { path: 'client/app.tsx', source: 'export const app=1' }],
    [
      ...files,
      ...Array.from({ length: 32 }, (_, i) => ({
        path: 'client/n' + i + '.ts',
        source: 'export const n=1',
      })),
    ],
    [
      ...files,
      ...Array.from({ length: 4 }, (_, i) => ({
        path: 'client/n' + i + '.ts',
        source: 'a'.repeat(65536),
      })),
    ],
    [...files, { path: 'client/x.ts', source: 'a'.repeat(65537) }],
    [...files, { path: 'client/x.ts', source: '字'.repeat(22000) }],
    [...files, { path: 'client/x.ts', source: '\ud800' }],
    [...files, { path: 'client/x.ts', source: 'x', type: 'symlink' }],
  ]) {
    assert.throws(() => candidate(bad))
  }
})
test('A1 • reject file traversal, custom configuration and unapproved import edges', () => {
  const check = (path: string, source = 'export const n=1') =>
    candidate([...original.files, { path, source }])
  for (const path of [
    'package.json',
    'vite.config.ts',
    '/client/a.ts',
    'client/../a.ts',
    'client\\bad.ts',
    'client/.env',
    'server/api.js',
    'shared/B.tsx',
    'client/x.d.ts',
    'client/node_modules/thing.ts',
  ])
    assert.throws(() => check(path), path)
  for (const source of [
    'import fs from "node:fs"',
    'import "pg"',
    'export * from "../server/api.ts"',
    'import("./Row.tsx")',
    'const x=require("fs")',
    '/// <reference path="/tmp/no.ts" />',
    'import "https://invalid/"',
    'import "./missing.ts"',
    'import "@atom/server"',
  ])
    assert.throws(() => check('client/More.ts', source), source)
  assert.throws(() => check('client/bad.css', '@import "./app.css"'))
  assert.throws(() => check('client/bad.css', 'a {background: url(unapproved)}'))
  assert.throws(() => check('shared/more.ts', 'import "react"'))
  assert.throws(() => check('server/more.ts', 'import "../client/App.tsx"'))
})
test('A1 • authorize before scheduling, lookup and cancellation, never accept caller code', async () => {
  let starts = 0
  const { checks } = fixture(async (r) => {
    starts++
    return pass(r)
  })
  const r = request()
  for (const body of [
    { ...r, files: [] },
    { ...r, command: 'build' },
    { ...r, template: 'unknown' },
    { ...r, inputHash: digest('wrong') },
    { ...r, projectId: 'other' },
    { ...r, versionId: 'v2' },
    { ...r, deadline: Date.now() - 1 },
    { ...r, deadline: Date.now() + 3600000 },
  ]) {
    assert.throws(() => checks.submit(scope, body))
  }
  assert.throws(() => checks.submit({ ...scope, owner: 'other' }, r), /NOT_FOUND/)
  const done = checks.submit(scope, r)
  assert.throws(() => checks.submit({ ...scope, owner: 'other' }, r), /NOT_FOUND/)
  assert.throws(() => checks.read({ ...scope, owner: 'other' }, r.checkId), /NOT_FOUND/)
  assert.throws(() => checks.cancel({ ...scope, owner: 'other' }, r.checkId), /NOT_FOUND/)
  assert.equal((await done).status, 'passed')
  assert.equal(starts, 1)
})
test('A1 • identical concurrent requests and retries share one launch, changed input conflicts', async () => {
  let starts = 0
  const { checks } = fixture(async (r, c) => {
    starts++
    assert.equal(c.inputHash, r.inputHash)
    return pass(r)
  })
  const r = request()
  const first = checks.submit(scope, r)
  const again = checks.submit(scope, { ...r })
  assert.throws(() => checks.submit(scope, { ...r, deadline: r.deadline + 1 }), /CONFLICT/)
  Object.assign(r, { projectId: 'tampered' })
  const done = await first
  assert.equal(done.status, 'passed')
  assert.equal(done.projectId, 'project')
  assert.equal(done, await again)
  assert.equal(done, await checks.submit(scope, { ...r, projectId: 'project' }))
  assert.ok(Object.isFrozen(done))
  assert.equal(starts, 1)
})
test('A1 • cancel before dispatch or in flight, abort and discard late evidence', async () => {
  let starts = 0
  let release!: (value: unknown) => void
  const pending = new Promise<unknown>((resolve) => {
    release = resolve
  })
  let signal: AbortSignal | undefined
  const { checks } = fixture(async (_r, _c, s) => {
    starts++
    signal = s
    return pending
  })
  const r = request(),
    first = checks.submit(scope, r)
  checks.cancel(scope, r.checkId)
  assert.equal((await first).status, 'cancelled')
  assert.equal(starts, 0)
  const r2 = request(),
    second = checks.submit(scope, r2)
  await tick()
  checks.cancel(scope, r2.checkId)
  assert.equal((await second).status, 'cancelled')
  assert.ok(signal?.aborted)
  release(pass(r2))
  await tick()
  assert.equal(checks.read(scope, r2.checkId).status, 'cancelled')
  assert.equal(starts, 1)
})
test('A1 • reject late, stale and revoked results, even when the runner ignores abort', async () => {
  for (const reason of ['timeout', 'stale', 'revoked'] as const) {
    const r = request()
    let now = r.deadline - 50
    const { checks, change } = fixture(
      async (job) => {
        if (reason === 'timeout') now = r.deadline
        else change(reason === 'stale' ? samples.mount : undefined)
        return pass(job)
      },
      () => now,
    )
    const result = await checks.submit(scope, r)
    assert.equal(result.status, reason)
    assert.ok(!('clientHash' in result))
    if (reason === 'revoked') assert.throws(() => checks.read(scope, r.checkId), /NOT_FOUND/)
  }
})
test('A1 • reject forged receipts and incomplete checks without leaking error details', async () => {
  for (const invalid of [
    { checkId: 'other' },
    { projectId: 'other' },
    { inputHash: digest('wrong') },
    { versionId: 'v4' },
    { template: 'other' },
    { deadline: 0 },
    { serverHash: 'invalid' },
    { stages: ['compile'] },
    { raw: 'private' },
  ]) {
    const { checks } = fixture(async (r) => ({ ...pass(r), ...invalid }))
    const result = await checks.submit(scope, request())
    assert.equal(result.status, 'platform_error')
    assert.ok(!JSON.stringify(result).includes('private'))
  }
  const { checks } = fixture(async () => {
    throw new Error('private')
  })
  const result = await checks.submit(scope, request())
  assert.equal(result.status, 'platform_error')
  assert.ok(!JSON.stringify(result).includes('private'))
})
test('A1 • preserve only typed code failure stages, never infer success from compilation', async () => {
  for (const stage of ['compile', 'runtime', 'mount', 'interaction']) {
    const { checks } = fixture(async (r) => ({ ...r, status: 'code_error', stage }))
    const r = request()
    assert.deepEqual(await checks.submit(scope, r), { ...r, status: 'code_error', stage })
  }
})

test('A1 • two grants for one owner cannot cross project scopes', async () => {
  const other = { ...scope, projectId: 'another' }
  const checks = new Checks(
    () => original,
    async (r) => pass(r),
  )
  const r = request()
  const done = checks.submit(scope, r)
  assert.throws(() => checks.submit(other, r), /NOT_FOUND/)
  assert.throws(() => checks.submit(other, { ...r, projectId: other.projectId }), /NOT_FOUND/)
  assert.throws(() => checks.read(other, r.checkId), /NOT_FOUND/)
  assert.throws(() => checks.cancel(other, r.checkId), /NOT_FOUND/)
  assert.equal((await done).status, 'passed')
})
test('A1 • timeout settles a stalled check and aborts it exactly once', async () => {
  let count = 0
  const { checks } = fixture(
    async (_, __, signal) =>
      new Promise(() =>
        signal.addEventListener('abort', () => {
          count++
        }),
      ),
    () => 1000,
  )
  const r = { ...request(), deadline: 1020 }
  const done = checks.submit(scope, r)
  assert.equal(checks.read(scope, r.checkId).status, 'running')
  assert.equal((await done).status, 'timeout')
  assert.equal(await checks.submit(scope, r), await done)
  assert.equal(count, 1)
})
test('A1 • invalidation between reservation and dispatch blocks launch and evidence reuse', async () => {
  let starts = 0
  const { checks, change } = fixture(async (r) => {
    starts++
    return pass(r)
  })
  const r = request()
  const first = checks.submit(scope, r)
  change(samples.interaction)
  assert.equal((await first).status, 'stale')
  assert.equal(starts, 0)
  change(original)
  const second = request()
  assert.equal((await checks.submit(scope, second)).status, 'passed')
  change(samples.mount)
  assert.throws(() => checks.read(scope, second.checkId), /STALE/)
})
