import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { start, browserArgs } from '../server/local.ts'

test('real Chromium • archive operations, isolated origins and bounded recovery', async (t) => {
  const site = await start(0)
  const browser = await chromium.launch({
    args: browserArgs(site.pin),
    executablePath: process.env.CHROME_BIN,
  })
  t.after(async () => {
    await browser.close()
    await site.close()
  })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(5500)
  const capture = async (name: string) => {
    if (process.env.ATOM_EVIDENCE === '1')
      await page.screenshot({ path: 'validation/m1/' + name + '.png', fullPage: true })
  }
  const errors: string[] = [],
    urls: string[] = []
  page.on('pageerror', (error) => errors.push(error.name))
  page.on('request', (req) => urls.push(req.url()))
  await page.goto(site.url)
  const app = page.frameLocator('iframe[title="应用预览"]')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const ready = async () => {
    await page.locator('[data-phase="ready"], [data-phase="failed"]').waitFor()
    assert.equal(
      await page.locator('main').getAttribute('data-phase'),
      'ready',
      await page.locator('.panel').innerText(),
    )
  }
  const open = async (name: string) => {
    await button(name).click()
    await ready()
    return app.locator('#app').evaluate((node) => node.ownerDocument.location.origin)
  }
  const run = async () => {
    await button('重新运行').click()
    await ready()
  }
  await t.test('M1-01 • no live generation, source and rendered actions agree', async () => {
    await page.getByText('云端生成未开启').first().waitFor()
    assert.ok(await button('生成应用').isDisabled())
    assert.equal(await page.locator('iframe').count(), 0)
    await button('AA 分账器').waitFor()
    await capture('desk')
    const origin = await open('AA 分账器')
    assert.notEqual(origin, new URL(site.url).origin)
    assert.match(origin, /^https:\/\/[a-f0-9]{32}\.preview\.localhost:/)
    await app.locator('#amount').fill('120')
    for (const [people, answer] of [
      ['3', '40.00'],
      ['4', '30.00'],
      ['0', '人数无效'],
    ] as const) {
      await app.locator('#people').fill(people)
      await app.locator('#calc').click()
      assert.equal(await app.locator('#result').textContent(), answer)
      if (people === '4') await capture('split')
    }
    await button('代码').click()
    await button('原文').click()
    await page.locator('.codeReader[data-view="raw"]').waitFor()
    const code = await page.locator('pre').textContent()
    assert.equal(
      createHash('sha256').update(code!).digest('hex'),
      'df1e4c2dbe1ab2a12d49bb2493ee492a73d90e913b79df52141fe65142325515',
    )
    await button('预览').click()
    assert.equal(await app.locator('#amount').inputValue(), '120')
  })
  await t.test('M1-05 • same storage key, different apps, native submit and reload', async () => {
    const todo = await open('待办清单')
    await app.locator('#title').fill('面包')
    await app.locator('#add').click()
    await app.locator('input[type=checkbox]').check()
    await page.getByText('本机记录已确认').waitFor()
    await run()
    assert.ok(await app.locator('input[type=checkbox]').isChecked())
    const other = await page.context().newPage()
    await other.goto(site.url)
    await other.getByRole('button', { name: '待办清单', exact: true }).click()
    await other.getByText('另一标签页正在使用这份样本').waitFor()
    assert.equal(await other.locator('iframe').count(), 0)
    await other.close()
    await button('空数据试跑').click()
    await ready()
    const clean = await app.locator('#app').evaluate((node) => node.ownerDocument.location.origin)
    assert.notEqual(clean, todo)
    assert.equal(await app.locator('li').count(), 0)
    await app.locator('#title').fill('临时')
    await app.locator('#add').click()
    await app.getByText('临时').waitFor()
    await button('返回原样本').click()
    await ready()
    assert.equal(await app.locator('li span').textContent(), '面包')
    const form = await open('表单待办')
    assert.notEqual(form, todo)
    assert.equal(await app.locator('li').count(), 0)
    await app.locator('#title').fill('橙子')
    await app.locator('#title').press('Enter')
    await app.getByText('橙子').waitFor()
    await page.getByText('本机记录已确认').waitFor()
    await run()
    assert.equal(
      await app
        .locator('li span')
        .allTextContents()
        .then((values) => values.join()),
      '橙子',
    )
    await page.reload()
    assert.equal(await open('待办清单'), todo)
    assert.equal(await app.locator('li span').textContent(), '面包')
    assert.ok(await app.locator('input[type=checkbox]').isChecked())
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 840 })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (width === 390) await capture('mobile')
    }
    await button('停止预览').click()
    await page.locator('[data-phase="stopped"]').waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
  })
  assert.deepEqual(errors, [])
  assert.ok(urls.every((url) => new URL(url).hostname.endsWith('.localhost')))
  assert.ok(urls.every((url) => !url.includes('?') && !url.includes('code=')))
  console.info('Chromium', browser.version(), 'requests', urls.length)
})
