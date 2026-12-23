import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixture, write, read, check, finish, response, stop, type Step } from './agent-fixture.ts'

const interactive = { interactive: true, limits: 'user-controlled' } as const
const marker = 'PRIVATE_RESPONSE_MARKER'
const message = {
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: marker }],
}
const cut: Step = (_, turn) => ({
  ...response('write_candidate', { base: null, code: marker }, turn),
  status: 'incomplete',
  incomplete_details: { reason: 'max_output_tokens', text: marker },
})
test('Responses • drop inert narration and metadata before history, dispatch one validated call', async (t) => {
  const f = await fixture(
    [
      () => {
        const r = response('write_candidate', { base: null, code: 'root.textContent="ok"' }, 1)
        return {
          ...r,
          output_text: marker,
          output: [
            { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: marker }] },
            message,
            { ...r.output[0], output_index: 2 },
          ],
        }
      },
      check(),
      finish(),
    ],
    10,
    interactive,
  )
  t.after(() => f.app.close())
  const id = await f.create()
  await (await f.claim(id)).observe()
  const r = await f.wait(id)
  assert.equal(r.reason, 'delivery_requested')
  assert.equal(r.turns, 3)
  assert.doesNotMatch(JSON.stringify([r, f.requests]), /PRIVATE_RESPONSE_MARKER|output_index/)
  assert.equal(r.events.find((e: { shape?: object }) => e.shape).shape.messages, 1)
})

test('Responses • truncate, missing or parallel calls get one clean correction with current state', async (t) => {
  const original = response(
    'read_context',
    { section: 'runtime', startLine: null, endLine: null },
    2,
  )
  for (const [issue, step] of [
    ['OUTPUT_LIMIT', cut],
    ['NO_CALL', () => ({ ...original, output: [message] })],
    [
      'MULTIPLE_CALLS',
      () => ({
        ...original,
        output: [...original.output, { ...original.output[0], call_id: 'extra' }],
      }),
    ],
  ] as const) {
    const f = await fixture([read(), step, write(), check(), finish()], 10, interactive)
    t.after(() => f.app.close())
    const id = await f.create()
    await (await f.claim(id)).observe()
    const r = await f.wait(id)
    assert.equal(r.reason, 'delivery_requested')
    assert.equal(r.usage.total, 2700)
    assert.equal(r.taskRemaining, 3)
    assert.equal(r.events.filter((e: { tool?: string }) => e.tool).length, 4)
    assert.equal(r.events.find((e: { correction?: boolean }) => e.correction).issue, issue)
    const [state, user, ...history] = JSON.parse(f.requests[2]!).input
    assert.match(state.content, new RegExp(issue))
    assert.equal(JSON.parse(state.content).remaining, 4)
    assert.equal(JSON.parse(user.content).goal, '做个清单')
    assert.equal(history.length, 2)
    assert.doesNotMatch(JSON.stringify([r, f.requests]), /PRIVATE_RESPONSE_MARKER/)
    assert.doesNotMatch(f.requests[3]!, new RegExp(issue))
  }
})

test('Responses • second failure stops, final turn and restricted runs never gain calls', async (t) => {
  for (const [steps, options, expected] of [
    [[cut, cut, write()], interactive, 2],
    [[cut, write()], {}, 1],
    [[read(), write(), check('static'), read('draft'), read(), cut, stop], interactive, 6],
  ] as const) {
    const f = await fixture([...steps], 10, options)
    t.after(() => f.app.close())
    const r = await f.wait(await f.create())
    assert.equal(f.requests.length, expected)
    assert.equal(r.detail, 'OUTPUT_LIMIT')
    assert.equal(r.reason, 'failed')
  }
})

test('Responses • unknown actions, refusals, unsafe or ambiguous calls never trigger correction', async (t) => {
  const r = response('write_candidate', { base: null, code: marker }, 1)
  const call = r.output[0]!
  for (const patch of [
    { output: [{ ...message, content: [{ type: 'refusal', refusal: marker }] }, call] },
    { output: [{ ...call, actions: [] }] },
    { output: [call, { ...call, call_id: 'second', name: 'publish' }] },
    { output: [call, call] },
    { output: [{ ...call, arguments: '{"a":0,"a":1}' }] },
    { output: [{ ...call, arguments: JSON.stringify({ base: null, code: marker, extra: true }) }] },
    { status: 'incomplete', incomplete_details: { reason: 'content_filter' } },
    { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, refusal: marker },
    { output: [{ type: 'web_search_call' }] },
    { choices: [] },
    { usage: null },
    { model: marker },
  ]) {
    const f = await fixture([() => ({ ...r, ...patch }), write()], 10, interactive)
    t.after(() => f.app.close())
    const out = await f.wait(await f.create())
    assert.equal(f.requests.length, 1)
    assert.ok(out.detail && out.detail !== 'PROTOCOL')
    assert.doesNotMatch(JSON.stringify(out), /PRIVATE_RESPONSE_MARKER|"tool":/)
  }
})

test('Responses • preserve the last verified draft and use the remaining finish turn to correct', async (t) => {
  const f = await fixture([read(), write(), read('draft'), check(), cut, finish()], 10, interactive)
  t.after(() => f.app.close())
  const id = await f.create()
  const probe = await f.claim(id)
  await probe.observe()
  const result = await f.wait(id)
  assert.equal(result.reason, 'delivery_requested')
  assert.equal(result.delivery.hash, probe.report.hash)
  assert.equal(result.turns, 6)
  assert.equal(JSON.parse(f.requests[0]!).max_output_tokens, 16384)
  assert.equal(JSON.parse(f.requests[5]!).max_output_tokens, 4096)
  assert.equal(JSON.parse(JSON.parse(f.requests[5]!).input[0].content).finishOnly, true)
})

test('Responses • stop without a new charge when there are too few turns for a complete first draft', async (t) => {
  const f = await fixture([read(), read('draft'), read(), cut, write()], 10, interactive)
  t.after(() => f.app.close())
  const result = await f.wait(await f.create())
  assert.equal(result.turns, 4)
  assert.equal(result.detail, 'OUTPUT_LIMIT')
  assert.equal(
    result.events.some((e: { correction?: boolean }) => e.correction),
    false,
  )
})

test('Responses • optional reasoning variants do not discard the second turn or enter history', async (t) => {
  for (const metadata of [
    {
      id: 'rs_1',
      content: [{ type: 'reasoning_text', text: marker }],
      summary: [],
      provider: marker,
    },
    { id: null, summary: null, status: null, index: null, encrypted_content: null },
    { summary: marker, encrypted_content: {} },
    {
      id: 'rs_2',
      summary: [{ text: marker }],
      encrypted_content: 'opaque_state',
      status: 'completed',
    },
  ]) {
    const f = await fixture(
      [
        read(),
        () => {
          const result = response(
            'write_candidate',
            { base: null, code: 'root.textContent="ok"' },
            2,
          )
          const extra = { type: 'reasoning', ...metadata }
          return {
            ...result,
            usage: { input_tokens: 26824, output_tokens: 7276, total_tokens: 34100 },
            output: metadata.id === 'rs_2' ? [extra, ...result.output] : [...result.output, extra],
          }
        },
        check(),
        finish(),
      ],
      10,
      interactive,
    )
    t.after(() => f.app.close())
    const id = await f.create()
    await (await f.claim(id)).observe()
    const status = await f.wait(id)
    assert.equal(status.reason, 'delivery_requested')
    assert.equal(status.turns, 4)
    assert.equal(
      status.events.some((e: { correction?: boolean }) => e.correction),
      false,
    )
    assert.doesNotMatch(JSON.stringify(status), /PRIVATE_RESPONSE_MARKER|opaque_state/)
    assert.doesNotMatch(JSON.stringify(f.requests), /PRIVATE_RESPONSE_MARKER/)
    const history = JSON.parse(f.requests[2]!).input.slice(2)
    assert.deepEqual(
      history.filter((i: { type: string }) => i.type === 'reasoning'),
      metadata.id === 'rs_2'
        ? [{ type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'opaque_state' }]
        : [],
    )
    assert.equal(history.at(-2).name, 'write_candidate')
    assert.equal(history.at(-1).call_id, history.at(-2).call_id)
  }
})

test('Responses • reasoning cannot mask a refusal, mixed action or invalid tool', async (t) => {
  const r = response('write_candidate', { base: null, code: marker }, 1)
  const call = r.output[0]!
  for (const [metadata, action, code] of [
    [{ refusal: marker }, call, 'REFUSAL'],
    [{ actions: [] }, call, 'MIXED_PROTOCOL'],
    [{ call_id: 'other', arguments: marker }, call, 'MIXED_PROTOCOL'],
    [{ content: marker }, { ...call, name: 'publish' }, 'DENIED'],
    [{ content: marker }, { ...call, arguments: '{}' }, 'INVALID_ARGUMENTS'],
    [{ content: marker }, { ...call, status: 'incomplete' }, 'ITEM_STATUS'],
  ] as const) {
    const f = await fixture(
      [() => ({ ...r, output: [action, { type: 'reasoning', ...metadata }] })],
      10,
      interactive,
    )
    t.after(() => f.app.close())
    const result = await f.wait(await f.create())
    assert.equal(result.detail, code)
    assert.equal(f.requests.length, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_RESPONSE_MARKER|"tool":/)
  }
})
