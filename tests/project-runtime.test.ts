import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Run, type Engine } from '../server/agent/runtime.ts'
import { Budget } from '../server/agent/budget.ts'
import { ProjectDraft } from '../server/agent/drafts.ts'
import type { ProjectBase } from '../server/agent/project-tools.ts'
import { fullStack, profiles, profileIds } from '../server/agent/profiles.ts'
import type { Input } from '../server/agent/context.ts'
import { digest } from '../server/agent/guard.ts'
import { stackOptions } from '../server/agent/stack-intent.ts'
import { samples } from './execution-fixture.ts'
import { response, type Step } from './agent-fixture.ts'

const js = 'static-js-v1',
  react = 'react-ts-v1'
const put = (path: string, source: string) => ({ op: 'put', path, source })
const select =
  (profile: string): Step =>
  () => ['select_runtime', { profile, reason: '匹配交互需求' }]
const write =
  (...changes: unknown[]): Step =>
  (s) => ['write_files', { baseRef: s.ref, changes }]
const check: Step = (s) => ['check_project', { ref: s.ref }]
const finish: Step = (s) => [
  'finish',
  { outcome: 'draft', ref: s.ref, reason: null, message: null },
]
const read =
  (path: string | null): Step =>
  (s) => [
    'read_project',
    {
      ref: path ? s.ref : null,
      target: path ? 'file' : 'template',
      path,
      startLine: null,
      endLine: null,
    },
  ]
const goal = '做一个计数器'
const app = profiles[react].entry
const main = profiles[js].entry
const counter =
  "import { useState } from 'react'\nimport './app.css'\nexport default function App(){const [n,set]=useState(0);return <button onClick={()=>set(n+1)}>{n}</button>}"
const native = "import './view.js'\ndocument.querySelector('#root').textContent='Hello'"
const materials = [{ kind: 'requirement' as const, id: 'original', order: 0, text: '保留按钮' }]

/** Synthetic provider only. Capture the exact wire requests, never evaluate a project. */
function harness(
  steps: Step[],
  input: Input = { goal },
  base?: ProjectBase,
  overrides: Partial<Engine> = {},
) {
  const requests: string[] = []
  const engine: Engine = {
    model: {
      model: 'offline',
      async send(body, signal) {
        const n = requests.push(body)
        assert.ok(!signal.aborted)
        const value = await steps[n - 1]!(JSON.parse(JSON.parse(body).input[0].content), n)
        return JSON.stringify(Array.isArray(value) ? response(value[0], value[1], n) : value)
      },
    },
    budget: new Budget('user-controlled'),
    now: Date.now,
    permitted: () => true,
    context: { budget: 65536 },
    ...overrides,
  }
  const run = new Run(
    { id: 'test', goalHash: digest(input.goal), used: 0 },
    'owner',
    input,
    engine,
    { base },
  )
  const done = async () => {
    await run.start()
    for (let i = 0; !run.ended && i < 2000; i++) await wait(10)
    assert.ok(run.ended)
    const status = run.status()
    assert.ok('reason' in status)
    return { ...status, answer: run.answer }
  }
  return { run, requests, done }
}

test('B1 • choose once and repair a React draft in exactly six decisions', async () => {
  const { run, requests, done } = harness(
    [
      select(react),
      write(put(app, 'export default function App( {')),
      check,
      write(put(app, counter), put('client/app.css', 'button{color:blue}')),
      check,
      finish,
    ],
    { goal: '请用 React 做计数器' },
  )
  const status = await done()
  assert.equal(status.reason, 'draft_requested', JSON.stringify(status))
  assert.equal(status.turns, 6)
  assert.equal(status.probeId, undefined)
  assert.equal(run.retryable, false)
  assert.equal(JSON.stringify(status).includes('useState'), false)
  const saved = run.projectDraft!
  assert.equal(saved.profile, react)
  assert.equal(saved.evidence.template, react)
  assert.equal(saved.candidate.files.length, 2)
  assert.deepEqual(saved.evidence.skipped, ['types', 'build', 'runtime', 'business'])
  const calls = requests.map((x) => JSON.parse(x))
  assert.deepEqual(
    calls[0].tools.map((t: { name: string }) => t.name),
    ['select_runtime', 'read_project', 'write_files', 'check_project', 'finish'],
  )
  assert.deepEqual(JSON.parse(calls[0].input[0].content).allowedProfiles, [react, fullStack])
  assert.equal(JSON.parse(calls[3].input.at(-1).output).ok, false)
  assert.equal(JSON.parse(calls[5].input.at(-1).output).ok, true)
  assert.ok(calls.every((c) => JSON.stringify(c.tools) === JSON.stringify(calls[0].tools)))
  assert.ok(calls.every((c, i) => c.input.length === 2 + 2 * i))
})

test('B1 • reopen a native multi-file project, retrieve one file and preserve untouched bytes', async () => {
  const first = harness([
    select(js),
    write(put(main, native), put('client/view.js', 'export const title="untouched"')),
    check,
    finish,
  ])
  assert.equal((await first.done()).reason, 'draft_requested')
  const saved = first.run.projectDraft!
  const base = { ...saved, materials: [...materials, ...materials] }
  const next = harness(
    [read(main), write(put(main, native.replace('Hello', 'World'))), check, finish],
    { goal: '换标题' },
    base,
  )
  assert.equal((await next.done()).reason, 'draft_requested')
  const firstRequest = JSON.parse(next.requests[0]!)
  assert.equal(JSON.parse(firstRequest.input[0].content).profile, js)
  assert.deepEqual(JSON.parse(firstRequest.input[1].content).materials, [
    { kind: 'requirement', text: '保留按钮' },
  ])
  assert.ok(!next.requests[0]!.includes('Hello'))
  assert.ok(!next.requests[1]!.includes('untouched'))
  assert.equal(JSON.parse(JSON.parse(next.requests[1]!).input.at(-1).output).text, native)
  assert.equal(next.run.projectDraft!.baseHash, saved.candidate.inputHash)
  assert.deepEqual(
    next.run.projectDraft!.changes.map((x) => x.path),
    [main],
  )
  assert.equal(saved.candidate.files[0]!.source, native)
  const locked = harness([select(react)], { goal: '加一个按钮' }, base)
  assert.equal((await locked.done()).detail, 'PROFILE_LOCKED')
  const switchRun = harness([], { goal: '改用 React' }, base)
  assert.equal((await switchRun.done()).answer?.reason, 'migration')
  assert.equal(switchRun.requests.length, 0)
  const wrong = harness([], { goal }, { ...base, profile: react })
  assert.equal((await wrong.done()).detail, 'INVALID_PATH')
  assert.equal(wrong.requests.length, 0)
})

test('B1 • archived A1 full-stack files retain their exact hash through the tool protocol', async () => {
  const flow = harness(
    [
      select(fullStack),
      write(...samples.todo.files.map((f) => put(f.path, f.source))),
      check,
      finish,
    ],
    { goal: '用 React + Node.js 做待办' },
  )
  const status = await flow.done()
  assert.equal(status.reason, 'draft_requested', JSON.stringify(status))
  assert.deepEqual(flow.run.projectDraft?.candidate, samples.todo)
  assert.equal(flow.run.projectDraft!.evidence.template, fullStack)
})

test('B1 • unsupported directive requires a matching user answer, never a model fallback', async () => {
  const goal = '请用 Java Spring Boot 写待办'
  const unsupported = harness([select(js)], { goal })
  const answer = (await unsupported.done()).answer!
  assert.equal(answer.source, 'platform')
  assert.equal(answer.outcome, 'clarify')
  assert.equal(unsupported.requests.length, 0)
  const question = answer.message
  for (const reply of ['不行', '稍等', '可以使用任意技术栈吗']) {
    const blocked = harness([], { goal, clarification: { question, answer: reply } })
    assert.equal((await blocked.done()).answer?.outcome, 'unsupported')
    assert.equal(blocked.requests.length, 0)
  }
  const input = { goal, clarification: { question, answer: '使用 React + TypeScript' } }
  const conflict = harness([select(js)], input)
  assert.equal((await conflict.done()).detail, 'STACK_CONFLICT')
  assert.deepEqual(stackOptions(input), [react])
  const acknowledged = harness(
    [
      select(react),
      write(put(app, 'export default function App(){return <main/>}')),
      check,
      finish,
    ],
    input,
  )
  assert.equal((await acknowledged.done()).reason, 'draft_requested')
  const model = harness(
    [
      () => [
        'finish',
        { outcome: 'unsupported', reason: 'stack', message: '已确认替换', ref: null },
      ],
    ],
    { goal: '我想试试 Elixir' },
  )
  assert.equal((await model.done()).answer?.message, question)
})

test('B1 • directive guard distinguishes languages, frameworks, exclusions and topics', () => {
  for (const [goal, allowed] of [
    ['用原生 JavaScript', [js]],
    ['请使用 TypeScript', [react, fullStack]],
    ['用纯前端和 React', [react]],
    ['用 React + JS', []],
    ['用 Vue3 做待办', []],
    ['生成一个 Python 后端', []],
    ['开发语言：Java', []],
    ['我想要一个 React 项目', [react, fullStack]],
    ['这是一个教学应用，介绍 Java', profileIds],
    ['不要用 React', [js]],
    ['写一个介绍 Python 的页面', profileIds],
    ['请用 Node.js 实现后端', [fullStack]],
    ['use Python', []],
    ['不要用 Vue', profileIds],
    ['只用纯前端，使用 React', [react]],
    ['做一个纯前端待办', [js, react]],
    ['不要后端，不需要服务器', [js, react]],
    ['不需要 Node.js 后端', [js, react]],
    ['不需要用 Node.js，必须使用 React', [react]],
    ['使用 React，禁止采用后端', [react]],
    ['Use React, do not use Node.js', [react]],
    ['Use TypeScript without backend', [react]],
    ['使用 React，需要 Node.js', [fullStack]],
    ['每条记录必须保存在云端', [fullStack]],
    ['使用原生 JS，数据必须保存到云端', []],
    ['写一篇关于后端的文章', profileIds],
    ['做个库存系统', profileIds],
  ] as const)
    assert.deepEqual(stackOptions({ goal }), allowed, goal)
})

test('B1 • strict mode, cross-tool denial, stale references, replay, fake evidence and loop limit', async () => {
  const invalid: [Step[], string][] = [
    [[select('python')], 'INVALID_ARGUMENTS'],
    [
      [() => ['select_runtime', { profile: js, reason: 'test', command: 'install' }]],
      'INVALID_ARGUMENTS',
    ],
    [[write(put(main, 'x'))], 'PROFILE_REQUIRED'],
    [[select(js), select(react)], 'PROFILE_LOCKED'],
    [[select(js), () => ['write_candidate', { base: null, code: 'x' }]], 'DENIED'],
    [
      [select(js), () => ['finish', { outcome: 'ready', ref: null, message: null, reason: null }]],
      'INVALID_ARGUMENTS',
    ],
    [
      [select(js), () => ['write_files', { baseRef: 'old', changes: [put(main, 'x')] }]],
      'STALE_REF',
    ],
    [[select(js), write(put(main, 'x')), finish], 'UNCHECKED'],
    [[select(js), () => response('select_runtime', { profile: js, reason: 'test' }, 1)], 'REPLAY'],
    [[select(js), write(put(main, 'const token = "sk-test123456789"'))], 'CREDENTIAL'],
    [[select(js), read(null), read(null), read(null)], 'no_progress'],
  ]
  for (const [steps, expected] of invalid) {
    const h = harness(steps)
    const status = await h.done()
    assert.equal(status.detail ?? status.reason, expected)
    assert.equal(h.run.projectDraft, undefined)
  }
})

test('B1 • truncated or parallel requests never apply partial edits, correction is bounded', async () => {
  const cut: Step = (_, n) => ({
    ...response('write_files', { baseRef: null, changes: [put(main, 'partial')] }, n),
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
  })
  const parallel: Step = (_, n) => {
    const r = response('select_runtime', { profile: js, reason: 'x' }, n)
    return {
      ...r,
      output: [
        ...r.output,
        ...response('select_runtime', { profile: react, reason: 'y' }, n + 1).output,
      ],
    }
  }
  for (const [step, issue] of [
    [cut, 'OUTPUT_LIMIT'],
    [parallel, 'MULTIPLE_CALLS'],
  ] as const) {
    const h = harness([step, step], { goal }, undefined, { interactive: true })
    const state = await h.done()
    assert.equal(state.detail, issue)
    assert.equal(state.turns, 2)
    assert.equal(h.run.projectDraft, undefined)
    assert.ok(!h.requests[1]!.includes('partial'))
  }
})

test('B1 • frontend profiles deny backend files, packages, import escapes and invalid JS', async () => {
  for (const profile of [js, react] as const) {
    const draft = await ProjectDraft.open('test', undefined, undefined, profile)
    const entry = profiles[profile].entry
    for (const [extra, code] of [
      [put('server/api.ts', 'export {}'), 'INVALID_PATH'],
      [put(entry, "import '@atom/server'"), 'IMPORT_DENIED'],
      [put(entry, "import './missing.js'"), 'IMPORT_DENIED'],
      [put(entry, "import('react')"), 'IMPORT_DENIED'],
      [put('client/app.css', '@import "x"'), 'IMPORT_DENIED'],
    ] as const) {
      const changes = extra.path === entry ? [extra] : [put(entry, 'export {}'), extra]
      await assert.rejects(draft.write({ baseRef: null, changes }), { message: code })
      assert.equal(draft.writes, 0)
    }
    if (profile === js) {
      const { ref } = await draft.write({ baseRef: null, changes: [put(main, 'const x:number=0')] })
      assert.equal(draft.check(ref).ok, false)
      assert.throws(() => draft.finish(ref), /UNCHECKED/)
    }
  }
})

test('B1 • context overflow and cancellation discard pending snapshots', async () => {
  const big = harness(
    [select(js), write(put(main, '//' + 'a'.repeat(20000)))],
    { goal },
    undefined,
    { context: { budget: 16384 } },
  )
  assert.equal((await big.done()).detail, 'CONTEXT_HISTORY')
  assert.equal(big.requests.length, 2)
  assert.equal(big.run.projectDraft, undefined)
  const cancelled = harness([select(js), write(put(main, 'export {}')), check, finish])
  const end = cancelled.done()
  while (cancelled.requests.length < 2 && !cancelled.run.ended) await wait(1)
  cancelled.run.cancel()
  assert.equal((await end).reason, 'cancelled')
  assert.equal(cancelled.run.projectDraft, undefined)
})
