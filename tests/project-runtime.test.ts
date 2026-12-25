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

test('M3 • one finish correction is restricted to the checked draft or a stop', async () => {
  const invalid: Step = (s) => [
    'finish',
    { outcome: 'draft', ref: s.ref, reason: null, message: 'done' },
  ]
  const prefix = [select(js), write(put(main, 'document.body.textContent="Hi"')), check, invalid]
  const retry = (last: Step) =>
    harness([...prefix, last], { goal }, undefined, { interactive: true })
  const success = retry(finish)
  assert.equal((await success.done()).reason, 'draft_requested')
  const state = JSON.parse(JSON.parse(success.requests[4]!).input[0].content)
  assert.equal(state.correction.issue, 'FINISH')
  assert.equal(state.finishOnly, true)
  assert.deepEqual(state.draftArgs, {
    outcome: 'draft',
    ref: state.ref,
    reason: null,
    message: null,
  })
  const repeated = retry(invalid)
  assert.equal((await repeated.done()).detail, 'FINISH')
  assert.equal(repeated.requests.length, 5)
  const rewrite = retry(write(put(main, 'throw Error()')))
  assert.equal((await rewrite.done()).detail, 'DENIED')
  assert.equal(rewrite.run.projectDraft, undefined)
  const unchecked = harness([prefix[0]!, prefix[1]!, invalid], { goal }, undefined, {
    interactive: true,
  })
  assert.equal((await unchecked.done()).detail, 'FINISH')
  assert.equal(unchecked.requests.length, 3)
})

test('M3 • missing entry reports the required path and permits one complete replacement', async () => {
  const partial = write(put('client/style.css', '/* rejected-batch */'))
  for (const [profile, entry, source] of [
    [react, app, 'export default function App(){return <p>Hello</p>}'],
    [js, main, "document.querySelector('#root').textContent='Hello'"],
  ] as const) {
    const h = harness([select(profile), partial, write(put(entry, source)), check, finish])
    const state = await h.done()
    assert.equal(state.reason, 'draft_requested')
    const retry = JSON.parse(JSON.parse(h.requests[2]!).input[0].content)
    assert.deepEqual(retry.correction.diagnostic, { kind: 'MISSING_ENTRY', path: entry })
    assert.equal(retry.correction.issue, 'MISSING_ENTRY')
    assert.equal(retry.ref, null)
    assert.equal(retry.writesLeft, 2)
    assert.ok(!h.requests[2]!.includes('rejected-batch'))
    assert.ok(!JSON.stringify(h.run.projectDraft).includes('rejected-batch'))
  }
  const repeated = harness([select(react), partial, partial])
  assert.equal((await repeated.done()).detail, 'MISSING_ENTRY')
  assert.equal(repeated.requests.length, 3)
  assert.equal(repeated.run.projectDraft, undefined)
})

test('M3 • refused imports leave no files, return locations, and allow one atomic repair', async () => {
  const bad = write(put(app, "// do-not-replay\nimport {Snowflake} from 'lucide-react/icons'"))
  const valid = write(put(app, counter), put('client/app.css', 'button{color:blue}'))
  const h = harness([select(react), bad, valid, check, finish])
  const state = await h.done()
  assert.equal(state.reason, 'draft_requested', JSON.stringify(state))
  const retry = JSON.parse(JSON.parse(h.requests[2]!).input[0].content)
  assert.deepEqual(retry.correction.diagnostic, {
    path: app,
    kind: 'PACKAGE',
    line: 2,
    column: 25,
    specifier: 'lucide-react/icons',
  })
  assert.equal(retry.ref, null)
  assert.equal(retry.writesLeft, 2)
  assert(!h.requests[2]!.includes('do-not-replay'))
  assert.equal(state.events.find((e) => e.failureCode)?.tool, 'write_files')
  assert(!JSON.stringify(h.run.projectDraft).includes('lucide-react/icons'))
  const loop = harness([select(react), bad, bad, valid])
  assert.equal((await loop.done()).detail, 'IMPORT_DENIED')
  assert.equal(loop.requests.length, 3)
  assert.equal(loop.run.projectDraft, undefined)
})

test('M3 • local reference diagnostics distinguish missing files and extensions from hard refusals', async () => {
  for (const [code, reason, repair] of [
    ["import './Snow'", 'EXTENSION', true],
    ["import './Snow.tsx'", 'MISSING_FILE', true],
    ["import '../server/api.ts'", 'FORBIDDEN_IMPORT', false],
    ["import '../../outside.ts'", 'FORBIDDEN_IMPORT', false],
    ["import('data:text/javascript,hidden')", 'FORBIDDEN_IMPORT', false],
    ["import 'node:fs'", 'FORBIDDEN_IMPORT', false],
  ] as const) {
    const h = harness([select(react), write(put(app, code)), write(put(app, code))])
    const status = await h.done()
    const event = status.events.find((e) => e.failureCode)
    assert.equal(event?.importIssue?.kind, reason)
    assert.equal(status.turns, repair ? 3 : 2)
    assert.equal(status.detail, 'IMPORT_DENIED')
    if (!repair) assert.equal(event?.importIssue?.specifier, undefined)
  }
  const css = harness([
    select(react),
    write(
      put(app, counter),
      put('client/app.css', 'body{background:url(https://example.invalid/hidden)}'),
    ),
    write(put(app, counter), put('client/app.css', 'body{}')),
    check,
    finish,
  ])
  const status = await css.done()
  assert.equal(status.reason, 'draft_requested')
  assert.equal(status.events.find((e) => e.failureCode)?.importIssue?.kind, 'CSS_RESOURCE')
  assert(!css.requests[2]!.includes('example.invalid'))
})

test('M3 • full-stack imports can be corrected but too few turns never trigger another request', async () => {
  const files = samples.todo.files.map((f) => put(f.path, f.source))
  const missing = write(
    ...files.map((f) => (f.path === app ? put(app, "import './missing.tsx'") : f)),
  )
  const full = harness([select(fullStack), missing, write(...files), check, finish])
  assert.equal((await full.done()).reason, 'draft_requested')
  assert.equal(
    JSON.parse(JSON.parse(full.requests[2]!).input[0].content).correction.diagnostic.kind,
    'MISSING_FILE',
  )
  const late = harness([select(react), read(null), read(null), write(put(app, "import './Game'"))])
  const result = await late.done()
  assert.equal(result.detail, 'IMPORT_DENIED')
  assert.equal(late.requests.length, 4)
  assert.equal(result.events.find((e) => e.failureCode)?.repairRequested, false)
})

test('M3 • drop optional attempts oldest first under context pressure without trimming the goal', async () => {
  const recentAttempts = [
    { goal: 'first-attempt', state: 'failed' },
    { goal: 'recent-attempt', state: 'failed' },
  ]
  const stop: Step = () => [
    'finish',
    { outcome: 'stopped', ref: null, reason: 'other', message: null },
  ]
  const h = harness([stop], { goal, recentAttempts }, undefined, {
    context: { budget: 1, measure: (body) => (body.includes('first-attempt') ? 2 : 1) },
  })
  assert.equal((await h.done()).reason, 'stopped')
  const data = JSON.parse(JSON.parse(h.requests[0]!).input[1].content)
  assert.deepEqual(data.recentAttempts, [recentAttempts[1]])
  assert.equal(data.goal, goal)
  assert.equal(recentAttempts.length, 2)
})

test('M3-06 • declaration and inferred imports survive reopen, version-only edits invalidate evidence', async () => {
  const packageFile = (version: string) =>
    put('package.json', JSON.stringify({ dependencies: { clsx: version, unused: '~1.2.3' } }))
  const source = put(
    app,
    `import {clsx} from 'clsx'
 import {Snowflake} from 'lucide-react'
 export default function App(){return <Snowflake className={clsx('snow')}/>}`,
  )
  const first = harness([select(react), write(source, packageFile('2.1.0')), check, finish])
  assert.equal((await first.done()).reason, 'draft_requested')
  const deps = [
    { name: 'clsx', requested: '2.1.0', imported: true },
    { name: 'lucide-react', requested: null, imported: true },
    { name: 'unused', requested: '~1.2.3', imported: false },
  ]
  const state = (body: string) => JSON.parse(JSON.parse(body).input[0].content)
  assert.deepEqual(state(first.requests[2]!).dependencies, deps)
  const saved = first.run.projectDraft!
  const next = harness(
    [write(packageFile('^2.1.1')), check, finish],
    { goal: '升级依赖' },
    { ...saved, materials },
  )
  assert.equal((await next.done()).reason, 'draft_requested')
  assert.deepEqual(state(next.requests[0]!).dependencies, deps)
  assert.notEqual(saved.candidate.inputHash, next.run.projectDraft!.candidate.inputHash)
  assert.deepEqual(
    next.run.projectDraft!.changes.map((c) => c.path),
    ['package.json'],
  )
  const draft = await ProjectDraft.open('repair', saved.candidate, undefined, react)
  const ref = draft.ref!
  draft.check(ref)
  await draft.write({
    baseRef: ref,
    changes: [{ op: 'delete', path: 'package.json', source: null }],
  })
  assert.deepEqual(draft.dependencies, [{ ...deps[0], requested: null }, deps[1]])
  assert.throws(() => draft.finish(draft.ref!), /UNCHECKED/)
})

test('M3-06 • invalid version is correctable, forbidden manifest fields never become draft files', async () => {
  const file = put(main, "import 'clsx'")
  const bad = put('package.json', '{"dependencies":{"clsx":"latest"}}')
  const valid = put('package.json', '{"dependencies":{"clsx":"^2.1.0"}}')
  const run = harness([select(js), write(file, bad), write(file, valid), check, finish])
  assert.equal((await run.done()).reason, 'draft_requested')
  const state = JSON.parse(JSON.parse(run.requests[2]!).input[0].content)
  assert.equal(state.ref, null)
  assert.equal(state.writesLeft, 2)
  assert.equal(state.correction.diagnostic.kind, 'DEPENDENCY_VERSION')
  assert.equal(state.correction.diagnostic.specifier, 'clsx')
  const denied = harness([
    select(js),
    write(file, put('package.json', '{"dependencies":{},"scripts":{"postinstall":"no"}}')),
  ])
  assert.equal((await denied.done()).detail, 'IMPORT_DENIED')
  assert.equal(denied.requests.length, 2)
  assert.equal(denied.run.projectDraft, undefined)
  const full = await ProjectDraft.open('full')
  await assert.rejects(full.write({ baseRef: null, changes: [valid] }), /INVALID_PATH/)
})
