import type { AgentConfig } from '../server/agent/service.ts'
import { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { start, browserArgs } from '../server/local.ts'
import { replay } from '../server/replay.ts'

/** Exercise the same opt-in replay as the demo CLI, using a fresh independent profile. */
export async function setup(
  t: TestContext,
  custom?: (config: AgentConfig) => void,
  expectedErrors: string[] = [],
  hosted = false,
) {
  const config = await replay()
  custom?.(config)
  let turns = 0
  const send = config.model.send
  config.model.send = (body, signal) => {
    turns++
    return send(body, signal)
  }
  const site = await start(0, undefined, config, hosted)
  const browser = await chromium.launch({
    args: browserArgs(site.pin),
    executablePath: process.env.CHROME_BIN,
  })
  t.after(async () => {
    await browser.close()
    await site.close()
  })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, expectedErrors))
  page.setDefaultTimeout(5200)
  await page.goto(site.url)
  return { page, context, site, turns: () => turns }
}
export const btn = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
export const ready = async (p: Page) => p.getByText('已保存到本机', { exact: true }).first().waitFor()
export const frame = (p: Page) => p.frameLocator('iframe[title="应用预览"]')
export async function submit(p: Page, title: string) {
  await btn(p, title).click()
  await btn(p, '运行样本').click()
}
