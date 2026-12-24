import { chromium, type Browser } from 'playwright-core'
import { strict as assert } from 'node:assert'
import type { Task } from '../a1/shared/tasks.ts'

export type Observation = {
  chromium?: string
  sandbox?: 'enabled' | 'trusted-fixtures-only'
  api?: boolean
  phase?: string
  rowIds?: string[]
  toggled?: string
  remaining?: string
  blocked?: number
  closed?: boolean
}
type Failure = 'runtime' | 'mount' | 'interaction'
/** Launch only for catalog-verified inputs. Record host restrictions instead of claiming sandbox support. */
async function launch(obs: Observation): Promise<Browser> {
  const settings = {
    headless: true,
    timeout: 25000,
    env: {
      HOME: process.env.HOME ?? '/tmp',
      PATH: '/usr/bin:/bin',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers',
    },
  }
  try {
    const browser = await chromium.launch({ ...settings, chromiumSandbox: true })
    obs.sandbox = 'enabled'
    return browser
  } catch (e) {
    if (
      !(e instanceof Error) ||
      !/No usable sandbox|Failed to move to new namespace|Operation not permitted|zygote_host_impl_linux|setuid sandbox/i.test(
        e.message,
      )
    )
      throw e
    obs.sandbox = 'trusted-fixtures-only'
    return chromium.launch({ ...settings, chromiumSandbox: false })
  }
}

/** Test the built UI via its loopback API. Infrastructure exceptions propagate without being labeled app failures. */
export async function probe(
  port: number,
  obs: Observation,
  signal: AbortSignal,
): Promise<Failure | null> {
  const origin = 'http://127.0.0.1:' + port
  obs.phase = 'api'
  const response = await fetch(origin + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'list' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), [])
  obs.api = true
  obs.phase = 'launch'
  const browser = await launch(obs)
  let closing: Promise<void> | undefined
  const close = () => (closing ??= browser.close())
  const abort = () => {
    void close().catch(() => console.error('Browser shutdown failed'))
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    obs.chromium = browser.version()
    const page = await browser.newPage({ serviceWorkers: 'block' })
    page.setDefaultTimeout(9000)
    obs.blocked = 0
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      if (
        url.origin === origin &&
        ['/', '/frame', '/style.css', '/client.js', '/host.js', '/tasks'].includes(url.pathname)
      )
        return route.continue()
      obs.blocked = (obs.blocked ?? 0) + 1
      return route.abort()
    })
    let crashed = false
    page.on('pageerror', () => {
      crashed = true
    })
    obs.phase = 'startup'
    await page.goto(origin, { waitUntil: 'load' })
    const frame = page.frameLocator('iframe')
    const root = frame.locator('#root[data-state]')
    await root.waitFor({ state: 'attached' })
    if (crashed || (await root.getAttribute('data-state')) === 'exception') return 'runtime'
    obs.phase = 'mount'
    if (!(await frame.getByRole('heading', { name: '我的待办' }).isVisible())) return 'mount'
    obs.phase = 'interaction'
    const box = frame.getByRole('textbox', { name: '待办内容' })
    const boxes = frame.getByRole('checkbox')
    const add = frame.getByRole('button', { name: '添加' })
    const result = () =>
      page.waitForResponse((r) => r.url() === origin + '/tasks' && r.request().method() === 'POST')
    const title = '校对周报'
    const ids: string[] = []
    for (let i = 0; i < 2; i++) {
      await box.fill(title)
      const [answer] = await Promise.all([result(), add.click()])
      assert.equal(answer.status(), 200)
      const rows: Task[] = await answer.json()
      assert.equal(rows.length, i + 1)
      const row = rows[i]!
      assert.equal(row.title, title)
      assert.equal(row.done, false)
      assert.ok(row.id && !ids.includes(row.id))
      ids.push(row.id)
      await boxes.nth(i).waitFor()
    }
    obs.rowIds = ids
    const second = await boxes.nth(1).elementHandle()
    const [changed] = await Promise.all([result(), boxes.first().click()])
    assert.equal(changed.status(), 200)
    const after: Task[] = await changed.json()
    obs.toggled = changed.request().postDataJSON().id
    assert.equal(obs.toggled, ids[0])
    assert.deepEqual(
      after.map((row) => [row.id, row.done]),
      [
        [ids[0], true],
        [ids[1], false],
      ],
    )
    await frame.locator('input[type=checkbox]:checked').waitFor()
    await frame.getByRole('button', { name: '只看未完成' }).click()
    await boxes.nth(1).waitFor({ state: 'detached' })
    const kept = await second.evaluate((node) => node.isConnected)
    obs.remaining = kept ? ids[1] : ids[0]
    if (crashed) return 'runtime'
    if (!kept || (await boxes.count()) !== 1 || (await boxes.first().isChecked()))
      return 'interaction'
    obs.phase = 'complete'
    return null
  } finally {
    signal.removeEventListener('abort', abort)
    await close()
    obs.closed = !browser.isConnected()
  }
}
