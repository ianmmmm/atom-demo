import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { archives } from '../server/archives.ts'
import { start, browserArgs } from '../server/local.ts'
import { fixture, write, check, finish } from './agent-fixture.ts'

/** Test-only bridge. The archived app runs in a real browser. The tool choices and report relay come from this test. */
test('archive • a claimed candidate renders in Chromium before the test relays its observation', async (t) => {
  const sample = (await archives())[0]!
  const run = await fixture([write(sample.code), check(), finish()])
  t.after(() => run.app.close())
  const id = await run.create({ goal: '做 AA 分账器，金额保留两位，人数不能为零' })
  const probe = await run.claim(id)
  assert.equal(probe.report.hash, sample.hash)
  assert.equal(probe.code, sample.code)
  const site = await start(0, [{ ...sample, code: probe.code, hash: probe.report.hash }])
  const browser = await chromium
    .launch({
      args: browserArgs(site.pin),
      executablePath: process.env.CHROME_BIN,
    })
    .catch(async (error: unknown) => {
      await site.close()
      throw error
    })
  t.after(async () => {
    try {
      await browser.close()
    } finally {
      await site.close()
    }
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(5500)
  await page.goto(site.url)
  await page.getByRole('button', { name: sample.title, exact: true }).click()
  const ready = () => page.locator('main[data-phase="ready"]').waitFor()
  await ready()
  const frame = page.frameLocator('iframe[title="应用预览"]')
  const before = await frame.locator('#app').evaluate((node) => node.ownerDocument.location.origin)
  await page.getByRole('button', { name: '空数据试跑' }).click()
  await ready()
  assert.notEqual(
    await frame.locator('#app').evaluate((node) => node.ownerDocument.location.origin),
    before,
  )
  await frame.locator('#amount').fill('120')
  await frame.locator('#people').fill('3')
  await frame.locator('#calc').click()
  assert.equal(await frame.locator('#result').textContent(), '40.00')
  assert.equal(run.requests.length, 2)
  assert.equal((await probe.observe()).statusCode, 200)
  const result = await run.wait(id)
  assert.equal(result.reason, 'delivery_requested')
  assert.equal(result.delivery.hash, sample.hash)
  assert.equal(run.requests.length, 3)
})
