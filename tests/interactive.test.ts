import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Page } from 'playwright-core'
import { btn, frame, setup } from './desk-fixture.ts'
import { response } from './agent-fixture.ts'

const trial = (p: Page) => p.frameLocator('iframe[title="试用预览"]')
const composer = (p: Page) => p.getByRole('textbox', { name: '继续对话' })
const version = (p: Page, n: number) =>
  p
    .locator('.projectTitle')
    .filter({ hasText: 'V' + n })
    .waitFor()
async function submit(p: Page, text: string) {
  await composer(p).fill(text)
  await btn(p, '发送修改').click()
}

/** A synthetic tool chooser edits the real T1 baseline. Nothing in this fixture calls a provider. */
async function workspace(t: TestContext, hosted = false) {
  const payloads: string[] = []
  const instance = await setup(
    t,
    (c) => {
      delete c.mode
      c.interactive = true
      c.context = { budget: 65536 }
      c.limits = 'user-controlled'
      const original = c.model.send
      c.model.send = async (body, signal) => {
        payloads.push(body)
        const { input } = JSON.parse(body)
        const { goal, base, clarification } = JSON.parse(input[1].content)
        if (!base) return original(body, signal)
        const { ref, startupPassed } = JSON.parse(input[0].content)
        const call = (tool: string, args: object) =>
          JSON.stringify({
            ...response(tool, args, payloads.length),
            model: c.model.model,
            id: randomUUID(),
          })
        if (goal === '调整样式' && !clarification)
          return call('finish', {
            outcome: 'clarify',
            reason: 'missing_behavior',
            message: '需要哪种颜色？',
            ref: null,
          })
        if (startupPassed)
          return call('finish', { outcome: 'ready', ref, reason: null, message: null })
        if (ref) return call('check_candidate', { ref, mode: 'startup' })
        const label = JSON.stringify(clarification?.answer ?? goal)
        const extra =
          goal === '清空记录'
            ? 'localStorage.clear()'
            : `{
      const btn=document.createElement("button")
      btn.textContent=${label}
      btn.onclick=()=>{localStorage.setItem("note",crypto.randomUUID());btn.textContent="已记录"}
      root.prepend(btn)
     }`
        return call('write_candidate', { base: null, code: base.code + '\n;' + extra })
      }
    },
    [],
    hosted,
  )
  const { page, site } = instance
  if (!hosted) {
    await page.goto('about:blank')
    await page.goto(site.url + '#latest')
  }
  await version(page, 1)
  await btn(page, '停止预览').waitFor()
  return { ...instance, payloads }
}

for (const hosted of [false, true]) {
  test(
    (hosted ? 'Northflank' : 'Interactive') +
      ' • authentic T1, trial, discard, accept, reopen, undo and branch without touching V1',
    async (t) => {
      const { page, turns, payloads } = await workspace(t, hosted)
      assert.equal(turns(), 0)
      if (hosted) {
        assert.equal(await btn(page, '调试').count(), 0)
        const isolation = await frame(page)
          .locator('body')
          .evaluate(() => {
            return [
              self.origin,
              ...[
                () => document.cookie,
                () => parent.document.body,
                () => indexedDB.open('atom-studio'),
              ].map((read) => {
                try {
                  read()
                  return false
                } catch {
                  return true
                }
              }),
            ]
          })
        assert.deepEqual(isolation, ['null', true, true, true])
      }
      const amount = frame(page).getByRole('textbox', { name: '账单总额（元）' })
      await amount.fill('120')
      await frame(page).getByRole('textbox', { name: '分账人数' }).fill('3')
      await frame(page).getByText('¥ 40.00', { exact: true }).first().waitFor()
      await submit(page, '附加说明')
      await btn(page, '采用 V2').waitFor()
      await trial(page).getByText('附加说明').click()
      await trial(page).getByText('已记录').waitFor()
      await btn(page, '代码').click()
      assert.match(await page.locator('pre').innerText(), /附加说明/)
      await btn(page, '预览').click()
      await trial(page).getByRole('textbox', { name: '账单总额（元）' }).fill('168')
      await trial(page).getByRole('button', { name: '计算分账' }).click()
      await trial(page).getByText('¥ 84.00', { exact: true }).first().waitFor()
      if (process.env.ATOM_REVIEW_EVIDENCE === '1')
        await page.screenshot({ path: 'validation/m1/t1-trial.png' })
      await btn(page, '放弃修改').click()
      await page.getByText(/已放弃试用稿/).waitFor()
      await version(page, 1)
      assert.match(await amount.inputValue(), /^120/)
      assert.equal(turns(), 3)
      await submit(page, '添加备注')
      await btn(page, '采用 V2').click()
      await version(page, 2)
      await frame(page).getByText('添加备注').click()
      await page.getByText('本机记录已确认', { exact: true }).waitFor()
      const snapshot = await page
        .locator('iframe[title="应用预览"]')
        .contentFrame()
        .locator('body')
        .evaluate(() => localStorage.getItem('note'))
      assert.ok(snapshot)
      await submit(page, '增加标题')
      await btn(page, '采用 V3').click()
      await version(page, 3)
      await page.reload()
      await version(page, 3)
      await btn(page, '撤销上次修改').click()
      await btn(page, '恢复 V2').click()
      await version(page, 2)
      await frame(page).getByText('添加备注').waitFor()
      assert.equal(await frame(page).getByText('增加标题').count(), 0)
      assert.equal(turns(), 9)
      await submit(page, '改用备注栏')
      await btn(page, '采用 V4').click()
      await version(page, 4)
      assert.equal(turns(), 12)
      assert.doesNotMatch(payloads.at(-1)!, /增加标题|附加说明/)
      const last = JSON.parse(JSON.parse(payloads.at(-1)!).input[1].content)
      assert.ok(payloads.every((raw) => !raw.includes(snapshot)))
      assert.match(last.base.code, /添加备注/)

      assert.deepEqual(Object.keys(last.base).sort(), ['code', 'materials'])
      await submit(page, '清空记录')
      await page
        .getByText(/已保留 V4/)
        .first()
        .waitFor()
      await version(page, 4)
      assert.equal(turns(), 15)
      assert.equal(
        await frame(page)
          .locator('body')
          .evaluate(() => localStorage.getItem('note')),
        snapshot,
      )
    },
  )
}

test('Interactive • clarification, mobile decision and reload during trial keep the correct baseline', async (t) => {
  const { page, turns, payloads } = await workspace(t)
  await page.setViewportSize({ width: 390, height: 844 })
  await btn(page, '继续修改').click()
  await submit(page, '调整样式')
  await btn(page, '发送补充').waitFor()
  await composer(page).fill('浅蓝色')
  await btn(page, '发送补充').click()
  await btn(page, '采用 V2').waitFor()
  await trial(page).getByText('浅蓝色').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await btn(page, '采用 V2').click()
  await version(page, 2)
  await btn(page, '继续修改').click()
  await submit(page, '再调整')
  await btn(page, '采用 V3').waitFor()
  assert.match(payloads.at(-1)!, /调整样式/)
  assert.match(payloads.at(-1)!, /浅蓝色/)
  await page.reload()
  await version(page, 2)
  await frame(page).getByText('浅蓝色').waitFor()
  assert.equal(turns(), 7)
})

for (const hosted of [false, true]) {
  test(
    (hosted ? 'Northflank' : 'Interactive') +
      ' • start a different app, protect the prior one, then restore T1 without spending',
    async (t) => {
      const { page, turns, site } = await workspace(t, hosted)
      await btn(page, '新建应用').click()
      await page.getByText('云端体验', { exact: true }).waitFor()
      const box = page.getByRole('textbox', { name: '应用需求' })
      await box.fill('三题测验')
      await btn(page, '生成应用').click()
      await btn(page, '保留原作').click()
      await frame(page).getByRole('textbox', { name: '分账人数' }).waitFor()
      assert.equal(turns(), 3)
      await btn(page, '新建应用').click()
      await box.fill('三题测验')
      await btn(page, '生成应用').click()
      await btn(page, '替换并保存').click()
      await btn(page, '新建应用').waitFor()
      await page.goto('about:blank')
      await page.goto(hosted ? site.url : site.url + '#latest')
      await frame(page).getByRole('button', { name: '交卷' }).waitFor()
      await btn(page, '新建应用').click()
      page.once('dialog', (d) => d.accept())
      await page.getByRole('button', { name: /从 T1 分账器开始/ }).click()
      await frame(page).getByRole('textbox', { name: '分账人数' }).waitFor()
      assert.equal(turns(), 6)
    },
  )
}

test('Interactive • corrected creation and failed edit show separate, redacted traces', async (t) => {
  let turn = 0
  const { page, turns } = await setup(t, (c) => {
    delete c.mode
    c.interactive = true
    c.limits = 'user-controlled'
    c.context = { budget: 65536 }
    const replay = c.model.send
    c.model.send = async (body, signal) => {
      turn++
      if (turn >= 2 && turn <= 4) {
        const result = JSON.parse(await replay(body, signal))
        if (turn === 2)
          result.output.push({ type: 'reasoning', summary: null, content: 'PRIVATE_MARKER' })
        return JSON.stringify(result)
      }
      return JSON.stringify({
        ...response('write_candidate', { base: null, code: 'PRIVATE_MARKER' }, turn),
        model: c.model.model,
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      })
    }
  })
  await page.getByRole('textbox', { name: '应用需求' }).fill('三题测验')
  await btn(page, '生成应用').click()
  await frame(page).getByRole('button', { name: '交卷' }).waitFor()
  await page.getByText('已保存到本机', { exact: true }).first().waitFor()
  await page
    .locator('.correction')
    .filter({ hasText: /已请求模型纠正一次/ })
    .waitFor()
  await page.locator('.steps summary').click()
  assert.match(await page.locator('.steps').innerText(), /输入 500 · 输出 40 Token/)
  assert.match(await page.locator('.steps').innerText(), /1 条推理记录/)
  assert.doesNotMatch((await page.locator('body').textContent()) ?? '', /PRIVATE_MARKER/)
  assert.equal(turns(), 4)
  await submit(page, '修改标题')
  await page
    .getByRole('alert')
    .filter({ hasText: /已尝试纠正一次.*输出达到长度上限.*已保留 V1/ })
    .waitFor()
  await version(page, 1)
  await frame(page).getByRole('button', { name: '交卷' }).waitFor()
  assert.match((await page.locator('.steps').textContent()) ?? '', /执行详情 · 2 轮.*OUTPUT_LIMIT/s)
  assert.doesNotMatch((await page.locator('body').textContent()) ?? '', /PRIVATE_MARKER/)
  assert.equal(turns(), 6)
})
