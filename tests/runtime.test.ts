import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { fixture, write, read, check, finish, response, stop, type Step } from './agent-fixture.ts'

test('L1/L4 • six autonomous turns with a repair, a fresh probe and paired evidence', async (t) => {
  const f = await fixture([
    write('root.textContent="A"'),
    check(),
    read('draft'),
    write(),
    check(),
    finish(),
  ])
  t.after(() => f.app.close())
  const id = await f.create()
  const a = await f.claim(id)
  assert.equal(f.requests.length, 2)
  assert.equal((await a.observe('START_TYPE_ERROR')).statusCode, 200)
  const b = await f.claim(id)
  assert.notEqual(a.report.ref, b.report.ref)
  assert.equal((await a.observe('START_TYPE_ERROR')).statusCode, 200)
  assert.equal((await a.observe()).statusCode, 409)
  assert.equal((await b.observe()).statusCode, 200)
  const result = await f.wait(id)
  assert.equal(result.reason, 'delivery_requested')
  assert.equal(result.delivery.hash, b.report.hash)
  assert.equal(result.delivery.instanceId, b.report.instanceId)
  assert.equal(result.usage.total, 3240)
  assert.equal(f.requests.length, 6)
  for (const [i, body] of f.requests.entries()) {
    const req = JSON.parse(body)
    assert.equal(req.tools.length, 4)
    assert.deepEqual(req.tools, JSON.parse(f.requests[0]!).tools)
    assert.equal(req.store, false)
    assert.equal(req.parallel_tool_calls, false)
    assert.equal(req.tool_choice, 'required')
    assert.equal(req.input.length, 2 + i * 2)
    for (let j = 2; j < req.input.length; j += 2)
      assert.equal(req.input[j].call_id, req.input[j + 1].call_id)
    assert.ok(!body.includes(a.report.probeId) && !body.includes(a.report.claimKey))
  }
  assert.equal(JSON.parse(JSON.parse(f.requests[5]!).input[0].content).finishOnly, true)
  assert.ok(!JSON.stringify(result).includes('root.textContent'))
})

test('L3 • syntax failure is diagnostic, never a probe or an automatic repair', async (t) => {
  const f = await fixture([write('const ='), check(), stop])
  t.after(() => f.app.close())
  const result = await f.wait(await f.create())
  assert.equal(result.reason, 'stopped')
  assert.match(f.requests[2]!, /SYNTAX_ERROR/)
  assert.equal(f.requests.length, 3)
})

test('L5 • malformed, mixed, duplicate keys, denial, wrong model and missing usage do not dispatch', async (t) => {
  const call = response('write_candidate', { base: null, code: 'root.remove()' }, 1)
  const malformed = [
    { ...call, status: 'incomplete' },
    { ...call, model: 'other' },
    { ...call, usage: null },
    { ...call, usage: { input_tokens: 0, output_tokens: 40, total_tokens: 40 } },
    { ...call, usage: { input_tokens: 400, output_tokens: 4097, total_tokens: 4497 } },
    { ...call, tool_calls: call.output },
    { ...call, choices: [{ message: 'foreign action' }] },
    { ...call, refusal: 'refused' },
    { ...call, output: [{ ...call.output[0], status: 'incomplete' }] },
    { ...call, output: [...call.output, ...call.output] },
    { ...call, output: [...call.output, { type: 'message' }] },
    {
      ...call,
      output: [{ ...call.output[0], arguments: '{"base":null,"code":"a","co\\u0064e":"b"}' }],
    },
    JSON.stringify(call).replace('{"id":', '{"id":"bad","id":'),
    'not JSON',
    response(
      'read_context',
      { section: 'runtime', startLine: null, endLine: null, path: '/tmp' },
      1,
    ),
    response('publish', {}, 1),
    response('write_candidate', { base: null, code: ' ' }, 1),
  ]
  for (const value of malformed) {
    const f = await fixture([() => value])
    t.after(() => f.app.close())
    const result = await f.wait(await f.create())
    if (result.detail === 'USAGE_LIMIT') assert.equal(result.reason, 'exhausted')
    else assert.ok(['denied', 'failed'].includes(result.reason), JSON.stringify(result))
    assert.equal(
      result.events.some((e: { tool?: string }) => e.tool),
      false,
    )
    assert.equal(f.requests.length, 1)
  }
})

test('R2/R6 • stale evidence, repeated actions, write cap and last-turn restrictions', async (t) => {
  const paths: [Step[], string][] = [
    [[write(), check('static'), finish()], 'unverified'],
    [[write(), check('static'), check('static'), check('static')], 'no_progress'],
    [[write(), write(), write()], 'no_progress'],
    [[write(), write('root.textContent="B"'), write('root.textContent="C"')], 'denied'],
    [[read(), write(), read('draft'), check('static'), write('root.remove()'), read()], 'denied'],
    [[write(), () => ['check_candidate', { ref: 'stale', mode: 'startup' }]], 'denied'],
    [[write('fetch("https://invalid.example")'), check()], 'denied'],
  ]
  for (const [steps, reason] of paths) {
    const f = await fixture(steps)
    t.after(() => f.app.close())
    assert.equal((await f.wait(await f.create())).reason, reason)
    assert.equal(f.requests.length, steps.length)
  }
})

test('R3/S1 • idempotent create and claim, no cross-session access or replay after cancellation', async (t) => {
  const f = await fixture([write(), check(), finish()])
  t.after(() => f.app.close())
  const other = await f.session()
  const requestId = randomUUID()
  const id = await f.create({ requestId })
  assert.equal(await f.create({ requestId }), id)
  assert.equal((await f.post('runs', { requestId, goal: 'changed' })).statusCode, 409)
  const a = await f.claim(id)
  assert.equal(
    (await f.post(a.path, { claimKey: a.report.claimKey })).json().instanceId,
    a.report.instanceId,
  )
  assert.equal((await f.post(a.path, { claimKey: randomUUID() })).statusCode, 409)
  assert.equal((await f.get('run-requests/' + requestId)).json().runId, id)
  for (const result of [
    await other.get('runs/' + id),
    await other.get('run-requests/' + requestId),
    await other.post(a.path, { claimKey: a.report.claimKey }),
    await other.post('runs/' + id + '/cancel'),
    await other.post('runs/' + id + '/observation', a.report),
  ])
    assert.equal(result.statusCode, 404)
  assert.equal((await f.post('runs/' + id + '/cancel', {}, 'wrong')).statusCode, 403)
  assert.equal((await f.post('run-requests/' + requestId + '/cancel')).statusCode, 200)
  assert.equal((await f.wait(id)).reason, 'cancelled')
  assert.equal((await a.observe()).statusCode, 409)
  assert.equal(f.requests.length, 2)
})

test('Policy • CSS top positioning still checks the receiver, assigned value and frame boundaries', async (t) => {
  const placements = [
    'const a = { n: root, y: .5 }; a.n.style.top = a.y * 100 + "%"',
    'root.style.top="0"; root.textContent="ready"',
  ]
  for (const source of placements) {
    const f = await fixture([write(source), check(), finish()])
    t.after(() => f.app.close())
    const id = await f.create()
    const probe = await f.claim(id)
    assert.equal(probe.code, source)
    await probe.observe()
    assert.equal((await f.wait(id)).reason, 'delivery_requested')
  }
  for (const source of [
    'root.style.top = top',
    'root.style.top = window.top',
    'parent.document.body.style.top = "0"',
    'window.top = "0"',
    'root.style.top = fetch("/")',
    'root.style[top] = "0"',
    'root.style.top = "0"; window.parent.postMessage("a","*")',
    'root.style.top = "0"; window["top"]',
    'root.style.top = "0"; import("./other.js")',
  ]) {
    const f = await fixture([write(source), check()])
    t.after(() => f.app.close())
    const r = await f.wait(await f.create())
    assert.equal(r.detail, 'POLICY', source)
    assert.ok(r.policy?.rule)
    assert.equal(r.reason, 'denied')
    assert.equal(r.probeId, undefined)
  }
})
