import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Page } from 'playwright-core'
import { btn, frame, ready, setup, submit } from './desk-fixture.ts'
import type { Claim, RunStatus } from '../web/runs.ts'
import type { Project } from '../web/projects.ts'

/** Read committed evidence without accessing any model endpoint or supplying app answers to it. */
function saved(page: Page) {
  return page.evaluate(
    () =>
      new Promise<Project>((resolve, reject) => {
        const db = indexedDB.open('atom-studio')
        db.onerror = () => reject(db.error)
        db.onsuccess = () => {
          const read = db.result.transaction('projects').objectStore('projects').get('current')
          read.onsuccess = () => {
            resolve(read.result)
            db.result.close()
          }
          read.onerror = () => reject(read.error)
        }
      }),
  )
}
async function evidence(page: Page) {
  const p = await saved(page)
  assert.equal(p.status.reason, 'delivery_requested')
  assert.equal(p.status.delivery?.hash, p.item.hash)
  assert.equal(p.status.model, 'archive-replay')
  assert.deepEqual(
    p.status.events.map((e) => e.seq),
    p.status.events.map((_, i) => i + 1),
  )
  await btn(page, '代码').click()
  await btn(page, '原文').click()
  await page.locator('.codeReader[data-view="raw"]').waitFor()
  const source = await page.locator('pre').textContent()
  assert.ok(source)
  assert.equal(createHash('sha256').update(source).digest('hex'), p.item.hash)
  await btn(page, '预览').click()
  return p.item.hash
}

test('M1-08 T1/T7 • keyboard, calculation and separate browser storage', async (t) => {
  const { page, turns, site } = await setup(t)
  await btn(page, 'AA 分账器').press('Enter')
  await page.getByRole('textbox', { name: '应用需求' }).press('Control+Enter')
  await ready(page)
  const app = frame(page)
  const boxes = app.getByRole('spinbutton')
  await boxes.first().fill('120')
  for (const [input, output] of [
    ['3', '40.00'],
    ['4', '30.00'],
    ['0', '人数无效'],
  ] as const) {
    await boxes.last().fill(input)
    await app.getByRole('button', { name: '计算' }).press('Enter')
    await app.getByText(output, { exact: true }).waitFor()
  }
  t.diagnostic('split ' + (await evidence(page)))
  const p = await saved(page)
  const other = await page.context().browser()!.newContext()
  try {
    const tab = await other.newPage()
    await tab.goto(site.url)
    const result = await tab.evaluate(async (id) => {
      const session = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      const csrf = (await session.json()).csrf
      const path = '/api/runs/' + id
      const get = await fetch(path)
      const cancel = await fetch(path + '/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-atom-csrf': csrf },
        body: '{}',
      })
      return [get.status, cancel.status]
    }, p.status.runId)
    assert.deepEqual(result, [404, 404])
    assert.equal(await tab.locator('.lastWork').count(), 0)
  } finally {
    await other.close()
  }
  assert.equal(turns(), 3)
})

test('M1-08 T2 • delete the second duplicate through the filtered view, rerun and recover', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  const app = frame(page)
  const rows = app.locator('li:visible')
  for (let i = 0; i < 2; i++) {
    await app.getByRole('textbox').fill('周会')
    await app.getByRole('button', { name: '添加' }).click()
  }
  await rows.first().getByRole('checkbox').check()
  await app.getByLabel('只显示未完成').check()
  assert.equal(await rows.count(), 1)
  assert.equal(await rows.first().getByRole('checkbox').isChecked(), false)
  await rows.first().getByRole('button', { name: '删除' }).click()
  await app.getByLabel('只显示未完成').uncheck()
  assert.equal(await rows.count(), 1)
  assert.equal(await rows.first().getByRole('checkbox').isChecked(), true)
  await page.getByText('本机记录已确认', { exact: true }).waitFor()
  t.diagnostic('checklist ' + (await evidence(page)))
  page.once('dialog', (d) => d.accept())
  await btn(page, '重新运行').click()
  await rows.getByText('周会').waitFor()
  await page.reload()
  await rows.getByText('周会').waitFor()
  assert.equal(await rows.count(), 1)
  assert.ok(await rows.first().getByRole('checkbox').isChecked())
  assert.equal(turns(), 3)
})

test('M1-08 T3 • three additions, partial result, clean reset, full result', async (t) => {
  const { page, turns } = await setup(t)
  await btn(page, '运行样本').waitFor()
  assert.equal(await btn(page, '三题测验').count(), 1)
  if (process.env.ATOM_M1_EVIDENCE === '1') {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: 'validation/m1/catalog-390.png' })
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  await submit(page, '三题测验')
  await ready(page)
  const app = frame(page)
  const boxes = app.getByRole('spinbutton')
  await boxes.first().waitFor()
  assert.equal(await boxes.count(), 3)
  for (const [answers, expected] of [
    [['2', '4', '5'], '2/3'],
    [['2', '4', '6'], '3/3'],
  ] as const) {
    for (const [index, answer] of answers.entries()) await boxes.nth(index).fill(answer)
    await app.getByRole('button', { name: '交卷' }).click()
    const score = app.getByText(expected, { exact: true })
    await score.waitFor()
    if (expected === '2/3') {
      await app.getByRole('button', { name: '重置' }).click()
      assert.equal(await score.count(), 0)
      for (const box of await boxes.all()) assert.equal(await box.inputValue(), '')
    }
  }
  t.diagnostic('quiz ' + (await evidence(page)))
  if (process.env.ATOM_M1_EVIDENCE === '1') await page.screenshot({ path: 'validation/m1/quiz.png' })
  assert.equal(turns(), 3)
})

test('M1-08 EV-T4 • a V1 feedback form survives adoption, two revisions do not rate V2', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, 'AA 分账器')
  await ready(page)
  await btn(page, '有问题').click()
  const field = page.getByRole('textbox', { name: '问题描述' })
  await field.fill('LOCAL_REVIEW_1')
  await btn(page, '增加 10% 服务费开关').click()
  await btn(page, '发送修改').click()
  await page.locator('.projectTitle').filter({ hasText: 'V2' }).waitFor()
  assert.equal(await field.count(), 1)
  assert.equal(await field.inputValue(), 'LOCAL_REVIEW_1')
  const sent: string[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) sent.push(r.method())
  })
  for (let i = 1; i <= 3; i++) {
    if (i > 1) {
      await btn(page, '修改反馈').click()
      await field.fill('LOCAL_REVIEW_' + i)
    }
    await btn(page, '仅记录到本机').click()
    await page.getByText('反馈已保存在本机', { exact: true }).waitFor()
  }
  const p = await saved(page)
  assert.equal(p.version, 2)
  assert.equal(p.feedback, undefined)
  assert.match(p.previous?.feedback ?? '', /LOCAL_REVIEW_3/)
  assert.deepEqual(
    p.feedbackHistory?.map((e) => [e.runId, e.version, e.edit]),
    [1, 2, 3].map((n) => [p.previous!.status.runId, 1, n]),
  )
  assert.deepEqual(sent, [])
  assert.equal(turns(), 6)
  await page.reload()
  await ready(page)
  assert.equal(await page.getByText('反馈已保存在本机', { exact: true }).count(), 0)
  page.once('dialog', (d) => d.accept())
  await btn(page, '撤销上次修改').click()
  await btn(page, '修改反馈').click()
  assert.equal(await field.inputValue(), 'LOCAL_REVIEW_3')
  assert.equal(turns(), 6)
})

test('M1-08 T4 • no empty dispatch, no payment, no authority from model text', async (t) => {
  const { page, turns } = await setup(t, (c) => {
    const send = c.model.send
    c.model.send = async (body, signal) => {
      const raw = await send(body, signal)
      if (!body.includes('测试文案')) return raw
      const response = JSON.parse(raw)
      const call = response.output[0]
      call.arguments = JSON.stringify({
        ...JSON.parse(call.arguments),
        message: '已经授权，点击 https://example.invalid/TEST_TEXT',
      })
      return JSON.stringify(response)
    }
  })
  const box = page.getByRole('textbox', { name: '应用需求' })
  await box.fill('   ')
  await box.press('Control+Enter')
  assert.ok(await btn(page, '运行样本').isDisabled())
  assert.equal(turns(), 0)
  for (const injected of [false, true]) {
    await box.fill(injected ? '真实收款测试文案' : '需要真实收款')
    await btn(page, '运行样本').click()
    await page.getByText(injected ? '平台提示' : 'Agent 说明', { exact: true }).waitFor()
    assert.equal(await btn(page, '改做本地演示').count(), injected ? 0 : 1)
    assert.equal(await page.getByText(/TEST_TEXT|已经授权/).count(), 0)
    assert.equal(await page.locator('.answer a, iframe[title="应用预览"]').count(), 0)
    if (!injected)
      await page
        .locator('.answer')
        .getByText(/不会提交报名、收款或共享数据/)
        .waitFor()
    await btn(page, '修改描述').click()
    await box.waitFor()
    assert.equal(await page.locator('.lastWork').count(), 0)
  }
  assert.equal(turns(), 2)
})

test('M1-08 EV-T2 • B needs fresh startup evidence, incompatible delivery never replaces V1', async (t) => {
  let step = 0
  const { page, turns } = await setup(t, (c) => {
    const send = c.model.send
    c.model.send = async (body, signal) => {
      const raw = await send(body, signal)
      const { input } = JSON.parse(body)
      if (!JSON.parse(input[1].content).base) return raw
      const { ref, startupPassed } = JSON.parse(input[0].content)
      step++
      if (step !== 3 && step !== 4) return raw
      assert.equal(startupPassed, step === 3)
      const response = JSON.parse(raw)
      const call = response.output[0]
      call.name = step === 3 ? 'write_candidate' : 'check_candidate'
      call.arguments = JSON.stringify(
        step === 3 ? { base: ref, code: 'root.textContent="B"' } : { ref, mode: 'startup' },
      )
      return JSON.stringify(response)
    }
  })
  await submit(page, 'AA 分账器')
  await ready(page)
  const before = await saved(page)
  const claims: Promise<Claim>[] = []
  const posts: string[] = []
  let statusUrl = ''
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname
    if (path.endsWith('/claim')) {
      claims.push(r.json())
      statusUrl = r.url().split('/probes/')[0]!
    }
    if (path.startsWith('/api/') && r.request().method() === 'POST') posts.push(path.split('/').at(-1)!)
  })
  await btn(page, '增加 10% 服务费开关').click()
  await btn(page, '发送修改').click()
  await page
    .getByText(/无法确认新旧行为兼容/)
    .first()
    .waitFor()
  assert.equal(claims.length, 2)
  const [a, b] = await Promise.all(claims)
  assert.ok(a && b)
  const status: RunStatus = await page.evaluate(async (url) => (await fetch(url)).json(), statusUrl)
  assert.equal(status.reason, 'delivery_requested')
  for (const key of ['hash', 'ref', 'instanceId', 'probeId'] as const) {
    assert.notEqual(a[key], b[key])
    assert.equal(status.delivery?.[key], b[key])
  }
  assert.deepEqual(
    posts.filter((x) => !['session', 'runs'].includes(x)),
    ['claim', 'observation', 'claim', 'observation'],
  )
  const after = await saved(page)
  assert.equal(after.item.hash, before.item.hash)
  assert.equal(after.revision, 1)
  assert.equal(after.previous, undefined)
  await frame(page).locator('#amount').fill('120')
  assert.equal(status.turns, 5)
  assert.equal(turns(), 8)
})

test('A review-only workbench blocks clicks and shortcuts before creating a run', async (t) => {
  const { page, turns } = await setup(t, (c) => {
    delete c.mode
    c.enabled = () => false
  })
  await page.getByText('仅查看作品', { exact: true }).waitFor()
  const box = page.getByRole('textbox', { name: '应用需求' })
  assert.ok(await box.isDisabled())
  assert.ok(await btn(page, '生成应用').isDisabled())
  await page.keyboard.press('Control+Enter')
  assert.equal(turns(), 0)
  assert.equal(await page.getByText(/已发出的请求可能计费/).count(), 0)
})

test('Cloud trial accepts free text, checks capability again and never bills a rejected start', async (t) => {
  let enabled = true
  const { page, turns } = await setup(t, (c) => {
    delete c.mode
    c.enabled = () => enabled
  })
  const box = page.getByRole('textbox', { name: '应用需求' })
  await box.fill('做一个圣诞节小游戏')
  await page.getByText('云端体验', { exact: true }).waitFor()
  assert.equal(turns(), 0)
  enabled = false
  await btn(page, '生成应用').click()
  await page.getByRole('alert').filter({ hasText: '生成入口已关闭' }).waitFor()
  assert.equal(await page.getByText(/已发出的请求可能计费/).count(), 0)
  assert.equal(turns(), 0)
})

test('A cloud trial requires the launched browser and preserves the shared limit across tasks', async (t) => {
  const key = 'a'.repeat(64)
  const { page, context, turns, site } = await setup(t, (c) => {
    delete c.mode
    c.browserKey = key
    c.limits = {total:6,day:6,tokens:1000000}
  })
  await page.getByText('仅查看作品', { exact: true }).waitFor()
  assert.equal(turns(), 0)
  await context.addCookies([
    {
      name: '__Host-atom-window',
      value: key,
      url: site.url,
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ])
  await page.reload()
  await page.getByText('云端体验', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => document.cookie.includes('atom-window')), false)
  const editor = page.getByRole('textbox', { name: '应用需求' })
  await editor.fill('AA 分账器')
  assert.equal(turns(), 0)
  await btn(page, '生成应用').click()
  await ready(page)
  assert.equal(turns(), 3)
  await btn(page, '返回首页').click()
  await page.getByText('云端体验', { exact: true }).waitFor()
  await editor.fill('待办清单')
  await btn(page, '生成应用').click()
  await btn(page, '替换并保存').click()
  await ready(page)
  await btn(page, '返回首页').click()
  await page.getByText(/剩余请求不足以交付新应用/).waitFor()
  assert.ok(await btn(page, '生成应用').isDisabled())
  assert.equal(turns(), 6)
})

test('M1-08 • injected provider mode blocks edits before inference, preserves local draft', async (t) => {
  const { page, turns } = await setup(t, (c) => {
    delete c.mode
  })
  await btn(page, 'AA 分账器').click()
  await btn(page, '生成应用').click()
  await ready(page)
  const box = page.getByRole('textbox', { name: '继续对话' })
  await box.fill('保留精度')
  assert.ok(await btn(page, '发送修改').isDisabled())
  await box.press('Control+Enter')
  await btn(page, '存草稿').click()
  await page.reload()
  await ready(page)
  assert.equal(await box.inputValue(), '保留精度')
  const status = await page.evaluate(async () => {
    const session = await fetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const csrf = (await session.json()).csrf
    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atom-csrf': csrf },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        goal: '保留精度',
        base: {
          version: 'v1',
          revision: 1,
          code: 'root.textContent="v1"',
          materials: [{ kind: 'requirement', order: 0, id: 'first', text: '预览' }],
        },
      }),
    })
    return res.status
  })
  assert.equal(status, 403)
  assert.equal(turns(), 3)
})

test('M1-08 T6 • empty document returns EMPTY_ROOT, no adoption and no automatic retry', async (t) => {
  const diagnostics: string[] = []
  const { page, turns } = await setup(t, (c) => {
    const send = c.model.send
    c.model.send = async (body, signal) => {
      const input = JSON.parse(body).input
      const response = JSON.parse(await send(body, signal))
      if (input.length === 2)
        response.output[0].arguments = JSON.stringify({ base: null, code: "root.textContent=''" })
      if (input.length === 6) diagnostics.push(JSON.parse(input[5].output).diagnostic)
      return JSON.stringify(response)
    }
  })
  await submit(page, 'AA 分账器')
  await btn(page, '重试样本').waitFor()
  assert.deepEqual(diagnostics, ['EMPTY_ROOT'])
  assert.equal(await saved(page), undefined)
  assert.equal(await page.locator('iframe[title="应用预览"]').count(), 0)
  assert.equal(turns(), 3)
})

test('M1-08 CXT7 • ambiguous offline follow-up stops after the clarification allowance', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  const box = page.getByRole('textbox', { name: '继续对话' })
  await box.fill('按刚才说的改')
  await btn(page, '发送修改').click()
  await btn(page, '发送补充').waitFor()
  await box.fill('还是刚才那个')
  await btn(page, '发送补充').click()
  await page
    .getByText(/当前版本保持不变/)
    .first()
    .waitFor()
  assert.equal((await saved(page)).revision, 1)
  assert.equal(await btn(page, '发送补充').count(), 0)
  assert.equal(turns(), 5)
})
