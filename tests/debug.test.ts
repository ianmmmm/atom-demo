import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { fixture, response, stop, check, finish } from './agent-fixture.ts'
import { btn, setup, ready } from './desk-fixture.ts'

test('Debug • opt in per run, redact content on both sides, isolate owners and expire', async (t) => {
  let now = 0
  const f = await fixture(
    [
      stop,
      () => {
        const r = response(
          'write_candidate',
          { base: null, code: 'root.textContent="TRACE_SCRIPT"' },
          2,
        )
        return {
          ...r,
          headers: { authorization: 'PRIVATE_HEADER' },
          output: [
            {
              type: 'reasoning',
              id: 'rs_1',
              encrypted_content: 'PRIVATE_STATE',
              summary: [{ text: 'PRIVATE_SUMMARY' }],
            },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '准备写入' }],
            },
            ...r.output,
          ],
        }
      },
      check(),
      finish(),
      stop,
      stop,
    ],
    10,
    { interactive: true, now: () => now },
  )
  t.after(() => f.app.close())
  const path = (id: string) => 'runs/' + id + '/debug'
  const off = await f.create()
  await f.wait(off)
  assert.equal((await f.get(path(off))).statusCode, 404)
  const id = await f.create({ debug: true, goal: 'TRACE_GOAL' })
  await (await f.claim(id)).observe()
  const status = await f.wait(id)
  assert.doesNotMatch(JSON.stringify(status), /TRACE_SCRIPT|TRACE_GOAL|PRIVATE_|准备写入/)
  const r = await f.get(path(id))
  assert.equal(r.statusCode, 200)
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(Number(r.headers['x-atom-debug-ttl']), 600000)
  assert.doesNotMatch(r.body, /PRIVATE_/)
  assert.match(r.body, /TRACE_SCRIPT/)
  assert.match(r.body, /准备写入/)
  assert.equal(r.json()[0].input.instructions, JSON.parse(f.requests[1]!).instructions)
  assert.match(r.json()[0].input.input[1].content, /TRACE_GOAL/)
  assert.equal(r.json().length, 3)
  assert.match(f.requests[2]!, /PRIVATE_STATE/)
  assert.ok(f.requests.every((body) => !body.includes('"debug"')))
  const other = await f.session()
  assert.equal((await other.get(path(id))).statusCode, 404)
  assert.equal((await other.post(path(id) + '/clear')).statusCode, 404)
  assert.equal((await f.post(path(id) + '/clear', {}, 'bad')).statusCode, 403)
  assert.equal((await f.post(path(id) + '/clear')).statusCode, 200)
  assert.equal((await f.get(path(id))).statusCode, 404)
  const next = await f.create({ debug: true })
  await f.wait(next)
  const last = await f.create({ debug: true })
  await f.wait(last)
  assert.equal((await f.get(path(next))).statusCode, 404)
  now += 600000
  assert.equal((await f.get(path(last))).statusCode, 404)
})

test('Debug • redact marked credentials on failure and refuse opt-in outside the studio', async (t) => {
  const f = await fixture(
    [() => response('write_candidate', { base: null, code: 'const password="PRIVATE_TOKEN"' }, 1)],
    10,
    { interactive: true },
  )
  t.after(() => f.app.close())
  const id = await f.create({ debug: true })
  assert.equal((await f.wait(id)).reason, 'denied')
  const trace = await f.get('runs/' + id + '/debug')
  assert.match(trace.body, /已隐藏/)
  assert.doesNotMatch(trace.body, /PRIVATE_TOKEN/)
  const closed = await fixture([stop])
  t.after(() => closed.app.close())
  assert.equal(
    (await closed.post('runs', { requestId: randomUUID(), goal: 'test', debug: true })).statusCode,
    403,
  )
  assert.equal(closed.requests.length, 0)
})

test('Debug • inspect actual request and response, toggle JSON, inspect failed edit, clear', async (t) => {
  let now = 0
  const { page, turns } = await setup(t, (c) => {
    c.now = () => now
    delete c.mode
    c.interactive = true
    c.context = { budget: 65536 }
    c.limits = 'user-controlled'
    const send = c.model.send
    c.model.send = async (body, signal) => {
      if (JSON.parse(JSON.parse(body).input[1].content).base)
        return JSON.stringify({
          ...response('publish', { example: '<b>UNTRUSTED</b>' }, 4),
          model: c.model.model,
        })
      return send(body, signal)
    }
  })
  const panel = page.getByRole('dialog', { name: '模型调试' })
  await btn(page, '模型调试').click()
  const toggle = panel.getByRole('checkbox', { name: '开启调试' })
  assert.equal(await toggle.isChecked(), false)
  await toggle.check()
  await btn(page, '关闭调试面板').click()
  assert.equal(turns(), 0)
  await page.getByRole('textbox', { name: '应用需求' }).fill('三题测验')
  await btn(page, '生成应用').click()
  await ready(page)
  await btn(page, '模型调试').click()
  await btn(page, '第 1 轮').click()
  const text = panel.locator('pre')
  await text.filter({ hasText: '三题测验' }).waitFor()
  assert.match(await text.innerText(), /instructions/)
  await btn(page, '模型输出').click()
  assert.match(await text.innerText(), /write_candidate/)
  await btn(page, 'JSON').click()
  assert.equal(JSON.parse(await text.innerText()).output[0].name, 'write_candidate')
  await btn(page, '第 3 轮').click()
  assert.equal(JSON.parse(await text.innerText()).output[0].name, 'finish')
  await btn(page, '关闭调试面板').click()
  await page.getByRole('textbox', { name: '继续对话' }).fill('测试修改')
  await btn(page, '发送修改').click()
  await page.getByRole('alert').filter({ hasText: '已保留 V1' }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await btn(page, '模型调试').click()
  await text.filter({ hasText: 'UNTRUSTED' }).waitFor()
  assert.equal(await text.locator('b').count(), 0)
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await btn(page, '关闭调试面板').click()
  now = 599000
  await btn(page, '模型调试').click()
  await text.filter({ hasText: 'UNTRUSTED' }).waitFor()
  await panel.getByText('调试记录已过期。').waitFor()
  assert.doesNotMatch(await panel.innerText(), /UNTRUSTED/)
  const cleared = page.waitForResponse((r) => r.url().endsWith('/debug/clear'))
  await toggle.uncheck()
  assert.equal((await cleared).status(), 200)
  assert.equal(await text.count(), 0)
  assert.equal(turns(), 4)
})

test('Debug • show policy rule and original coordinates without running a denied draft', async (t) => {
  const f = await fixture(
    [() => ['write_candidate', { base: null, code: 'const note="local"\n  fetch("/")' }], check()],
    10,
    { interactive: true },
  )
  t.after(() => f.app.close())
  const id = await f.create({ debug: true })
  const status = await f.wait(id)
  assert.equal(status.reason, 'denied')
  assert.equal(status.detail, 'POLICY')
  assert.equal(status.turns, 2)
  assert.equal(status.delivery, undefined)
  const trace = await f.get('runs/' + id + '/debug')
  assert.deepEqual(trace.json()[1].policy, { rule: 'fetch', line: 2, column: 3 })
})
