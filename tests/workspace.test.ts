import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'
import { setup, btn, ready, frame, submit } from './desk-fixture.ts'

async function widths(p: Page, screen: string) {
  for (const width of [320, 390, 768, 1024, 1440]) {
    await p.setViewportSize({ width, height: width < 800 ? 844 : 900 })
    if (screen === 'create')
      assert.ok(await p.getByRole('heading', { name: '想做个什么应用？' }).isVisible())
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), screen + width)
    if (process.env.ATOM_STUDIO_EVIDENCE === '1' && [390, 1440].includes(width))
      await p.screenshot({ path: 'validation/m1/' + screen + '-' + width + '.png' })
  }
}

test('M1-02/06 • explicit submission, lost receipts, real preview, feedback and no extra calls', async (t) => {
  const { page, turns } = await setup(t)
  const prompt = page.getByRole('textbox', { name: '应用需求' })
  const send = btn(page, '运行样本')
  await prompt.waitFor()
  await widths(page, 'create')
  await prompt.fill('   ')
  assert.ok(await send.isDisabled())
  await prompt.fill('草稿')
  await prompt.press('Enter')
  assert.equal(await prompt.inputValue(), '草稿\n')
  await prompt.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
  page.once('dialog', (d) => d.dismiss())
  await btn(page, 'AA 分账器').click()
  assert.equal(await prompt.inputValue(), '草稿\n')
  assert.equal(turns(), 0)
  await prompt.fill('')
  const attempts = { create: 0, claim: 0, observe: 0 }
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (path === '/api/runs') attempts.create++
    if (path.endsWith('/claim')) attempts.claim++
    if (path.endsWith('/observation')) attempts.observe++
  })
  await page.evaluate(() => {
    const send = window.fetch.bind(window)
    const seen = new Set<string>()
    window.fetch = async (url, init) => {
      const response = await send(url, init)
      const path = new URL(response.url).pathname
      if (/^\/api\/runs$|\/(claim|observation)$/.test(path) && !seen.has(path)) {
        seen.add(path)
        throw new TypeError('Lost receipt')
      }
      return response
    }
  })
  await btn(page, 'AA 分账器').click()
  await send.evaluate((b) => {
    if (b instanceof HTMLElement) {
      b.click()
      b.click()
    }
  })
  const composer = page.getByRole('textbox', { name: '继续对话' })
  await composer.fill('加服务费开关')
  await ready(page)
  assert.deepEqual(attempts, { create: 1, claim: 2, observe: 2 })
  const app = frame(page)
  await app.locator('#amount').fill('120')
  for (const [n, result] of [
    ['3', '40.00'],
    ['0', '人数无效'],
    ['4', '30.00'],
  ] as const) {
    await app.locator('#people').fill(n)
    await app.locator('#calc').click()
    assert.equal(await app.locator('#result').textContent(), result)
  }
  await btn(page, '代码').click()
  await btn(page, '复制代码').click()
  await page.getByText('已复制', { exact: true }).waitFor()
  await btn(page, '原文').click()
  await page.locator('.codeReader[data-view="raw"]').waitFor()
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    await page.locator('pre').textContent(),
  )
  await btn(page, '预览').click()
  await btn(page, '放大预览').click()
  await page.keyboard.press('Escape')
  assert.equal(await app.locator('#people').inputValue(), '4')
  assert.equal(await composer.inputValue(), '加服务费开关')
  await page.mouse.click(12, 288)
  await widths(page, 'studio')
  await btn(page, '停止预览').click()
  assert.equal(await page.locator('iframe').count(), 0)
  page.once('dialog', (d) => d.accept())
  await btn(page, '重新运行').click()
  await app.locator('#calc').waitFor()
  await btn(page, '做到了').click()
  await page.getByText('反馈已保存在本机').waitFor()
  page.once('dialog', (d) => d.accept())
  await btn(page, '重新运行').click()
  await app.locator('#calc').waitFor()
  await page.reload()
  await ready(page)
  await page.getByText('反馈已保存在本机').waitFor()
  assert.equal(turns(), 3)
})

test('M1-07 • one adopted project, data recovery, explicit replacement and refusal', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  await frame(page).locator('#title').fill('先保留我')
  await frame(page).locator('#add').click()
  await page.getByText('本机记录已确认').waitFor()
  await page.reload()
  await ready(page)
  await frame(page).getByText('先保留我').waitFor()
  await btn(page, '返回首页').click()
  await submit(page, 'AA 分账器')
  await btn(page, '保留原作').click()
  await frame(page).getByText('先保留我').waitFor()
  await btn(page, '返回首页').click()
  await submit(page, 'AA 分账器')
  await btn(page, '替换并保存').click()
  await ready(page)
  await page.reload()
  await frame(page).locator('#calc').waitFor()
  assert.equal(turns(), 9)
})

test('M1-02 • clarification, explicit local demo consent and persistent scope', async (t) => {
  const { page, turns } = await setup(t)
  await page.getByRole('textbox', { name: '应用需求' }).fill('做个管理系统')
  await btn(page, '运行样本').click()
  await page.getByText('Agent 提问', { exact: true }).waitFor()
  await page.getByRole('textbox', { name: '继续对话' }).fill('收集访客报名')
  await btn(page, '发送补充').click()
  await page.getByText('Agent 说明', { exact: true }).waitFor()
  assert.equal(turns(), 2)
  await btn(page, '改做本地演示').click()
  await ready(page)
  await page.reload()
  await ready(page)
  await page.getByText('收集访客报名', { exact: true }).waitFor()
  await page.getByText('本地演示', { exact: true }).first().waitFor()
  assert.equal(turns(), 5)
})

test('M1-07 • stop during a delayed claim invalidates the page before the result arrives', async (t) => {
  const { page, turns } = await setup(t)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/claim', async (route) => {
    await held
    await route.continue()
  })
  const pending = page.waitForRequest('**/claim')
  await submit(page, 'AA 分账器')
  await pending
  const stopped = page.waitForResponse('**/cancel')
  await btn(page, '停止').click()
  release()
  assert.equal((await stopped).status(), 200)
  await page.getByText('已停止接收结果', { exact: true }).first().waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  await btn(page, '重试样本').waitFor()
  page.once('dialog', (d) => d.accept())
  await btn(page, '重试样本').click()
  await ready(page)
  assert.equal(turns(), 5)
})

test('M1-07 • interrupted claim never starts the same probe in a second document', async (t) => {
  const { page, turns } = await setup(t)
  await page.evaluate(() => {
    const send = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      const res = await send(url, init)
      if (res.url.endsWith('/claim')) {
        document.body.dataset.received = 'yes'
        return new Promise<Response>(() => {})
      }
      return res
    }
  })
  await submit(page, '待办清单')
  await page.locator('body[data-received=yes]').waitFor()
  await page.reload()
  await page.getByRole('alert').filter({ hasText: '原试跑页' }).waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.equal(turns(), 2)
})

test('M1-07 • stale replacement rejected after a second tab commits first', async (t) => {
  const { page, context, site, turns } = await setup(t)
  await submit(page, '表单待办')
  await ready(page)
  await btn(page, '返回首页').click()
  const other = await context.newPage()
  other.setDefaultTimeout(5000)
  await other.goto(site.url)
  await other.getByText('继续上次作品').waitFor()
  await submit(page, 'AA 分账器')
  await btn(page, '保留原作').waitFor()
  await submit(other, '待办清单')
  await btn(other, '替换并保存').click()
  await ready(other)
  await btn(page, '替换并保存').click()
  await page.getByRole('alert').filter({ hasText: '另一标签页更新' }).waitFor()
  await page.goto(site.url)
  assert.match(await page.locator('.lastWork').innerText(), /待办清单/)
  assert.equal(turns(), 9)
})

test('M1-07 • a failed storage commit preserves the old pointer and permits local save retry', async (t) => {
  const { page, context, site, turns } = await setup(t)
  await submit(page, 'AA 分账器')
  await ready(page)
  await btn(page, '返回首页').click()
  await submit(page, '待办清单')
  await btn(page, '替换并保存').waitFor()
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (value, key) {
      if (key === 'current') {
        IDBObjectStore.prototype.put = put
        throw new DOMException('测试容量不足', 'QuotaExceededError')
      }
      return put.call(this, value, key)
    }
  })
  await btn(page, '替换并保存').click()
  await page.getByText('尚未保存', { exact: true }).waitFor()
  const other = await context.newPage()
  other.setDefaultTimeout(4000)
  await other.goto(site.url)
  assert.match(await other.locator('.lastWork').innerText(), /AA 分账器/)
  await btn(page, '重试保存').click()
  await ready(page)
  await page.reload()
  await frame(page).locator('#title').waitFor()
  assert.equal(turns(), 6)
})

test('M1-07 • actual startup failure, repaired instance, and mobile chat navigation', async (t) => {
  const { page, turns } = await setup(
    t,
    (config) => {
      const send = config.model.send
      config.model.send = async (body, signal) => {
        const req = JSON.parse(body)
        const original = JSON.parse(await send(body, signal))
        const call = original.output[0]
        const state = JSON.parse(req.input[0].content)
        if (!state.ref) call.arguments = JSON.stringify({ base: null, code: "throw Error('startup')" })
        else if (req.input.length === 6) {
          assert.match(req.input[5].output, /START_ERROR/)
          call.name = 'write_candidate'
          call.arguments = JSON.stringify({
            code: "root.innerHTML='<button id=calc>修复后</button>'",
            base: state.ref,
          })
        } else if (req.input.length === 8) {
          call.name = 'check_candidate'
          call.arguments = JSON.stringify({ ref: state.ref, mode: 'startup' })
        }
        return JSON.stringify(original)
      }
    },
    ['startup'],
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await submit(page, 'AA 分账器')
  await ready(page)
  await frame(page).locator('#calc').waitFor()
  await btn(page, '继续修改').click()
  const input = page.getByRole('textbox', { name: '继续对话' })
  await input.fill('保留两位')
  await btn(page, '存草稿').click()
  await btn(page, '代码').click()
  assert.doesNotMatch(await page.locator('pre').innerText(), /throw Error\('startup'\)/)
  await btn(page, '对话').click()
  await page.locator('summary').click()
  await page.getByText('START_ERROR', { exact: false }).first().waitFor()
  await page.reload()
  await ready(page)
  await btn(page, '继续修改').click()
  assert.equal(await input.inputValue(), '保留两位')
  assert.equal(turns(), 5)
})

test('M1-07 • refresh before pickup looks up the original submission and never creates another one', async (t) => {
  const { page, turns } = await setup(t)
  let creates = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/api/runs')) creates++
  })
  await page.evaluate(() => {
    const send = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      const res = await send(url, init)
      if (res.url.endsWith('/api/runs')) {
        document.body.dataset.created = 'yes'
        return new Promise<Response>(() => {})
      }
      return res
    }
  })
  await submit(page, 'AA 分账器')
  await page.locator('body[data-created=yes]').waitFor()
  await page.reload()
  await ready(page)
  await frame(page).locator('#calc').waitFor()
  assert.equal(creates, 1)
  assert.equal(turns(), 3)
})

test('M1-06 • a late runtime error before delivery invalidates adoption', async (t) => {
  const { page, turns } = await setup(
    t,
    (config) => {
      const send = config.model.send
      config.model.send = async (body, signal) => {
        const reply = JSON.parse(await send(body, signal))
        const call = reply.output[0]
        if (call.name === 'write_candidate')
          call.arguments = JSON.stringify({
            base: null,
            code: 'root.textContent="visible";setTimeout(()=>{throw Error("late")},180)',
          })
        if (call.name === 'finish') await new Promise((resolve) => setTimeout(resolve, 400))
        return JSON.stringify(reply)
      }
    },
    ['late'],
  )
  await submit(page, 'AA 分账器')
  await page.getByRole('alert').filter({ hasText: '未采用本次结果' }).waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  await btn(page, '返回首页').click()
  await btn(page, '运行样本').waitFor()
  assert.equal(await page.locator('.lastWork').count(), 0)
  assert.equal(turns(), 3)
})
