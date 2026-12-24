import { chromium, type Browser } from 'playwright-core'
import { strict as assert } from 'node:assert'
import type { Task } from '../a1/shared/tasks.ts'

export type Observation = {
  chromium?: string
  sandbox?: 'enabled'
  rootState?: 'committed' | 'exception'
  reactError?: string
  pageError?: string
  apiCalls?: number
  serviceWorkers?: number
  api?: boolean
  phase?: string
  rowIds?: string[]
  toggled?: string
  remaining?: string
  blocked?: number
  closed?: boolean
}
type Failure = 'runtime' | 'mount' | 'interaction'
/* Browser isolation is mandatory even though all fixture hashes are pinned. */
async function launch(obs: Observation): Promise<Browser> {
  const browser = await chromium.launch({
    chromiumSandbox: true,
    headless: true,
    timeout: 30000,
    env: {
      HOME: process.env.HOME ?? '/tmp',
      PATH: '/usr/bin:/bin',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers',
    },
  })
  obs.sandbox = 'enabled'
  return browser
}

/** Report bounded categories only, never page messages, source or stack traces. */
function pageIssue(error: Error): string {
  const msg = error.message
  if (/React is not defined/.test(msg)) return 'MISSING_REACT'
  if (/localStorage|sessionStorage|SecurityError|cross-origin/i.test(msg)) return 'ACCESS_DENIED'
  if (/postMessage|MessagePort|clone/i.test(msg)) return 'CHANNEL'
  if (/A1_RENDER_FAILURE/.test(msg)) return 'FIXTURE_RENDER_THROW'
  if (/SyntaxError|Unexpected token|import.meta/.test(msg)) return 'SCRIPT_SYNTAX'
  return ['ReferenceError', 'TypeError', 'SyntaxError', 'SecurityError'].includes(error.name)
    ? error.name
    : 'PAGE_ERROR'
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
    // The Playwright block shim reads navigator.serviceWorker in opaque frames.
    // Enforce worker-src 'none' in both documents instead, with a fresh context.
    const page = await browser.newPage()
    page.setDefaultTimeout(15000)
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
    obs.apiCalls = 0
    page.on('response', (r) => {
      if (r.url() === origin + '/tasks' && r.status() === 200)
        obs.apiCalls = (obs.apiCalls ?? 0) + 1
    })
    page.on('pageerror', (e) => {
      obs.pageError ??= pageIssue(e)
    })
    obs.phase = 'startup'
    await page.goto(origin, { waitUntil: 'load' })
    const frame = page.frameLocator('iframe')
    const root = frame.locator('#root[data-state]')
    await root.waitFor({ state: 'attached' })
    obs.serviceWorkers = page.context().serviceWorkers().length
    assert.equal(obs.serviceWorkers, 0)
    if (obs.pageError) throw Error('PAGE_ERROR')
    const state = await root.getAttribute('data-state')
    assert.ok(state === 'committed' || state === 'exception')
    obs.rootState = state
    if (state === 'exception') {
      const reason = await root.getAttribute('data-reason')
      obs.reactError =
        reason &&
        ['FIXTURE_RENDER_THROW', 'MISSING_REACT', 'REACT_INVARIANT', 'REFERENCE', 'TYPE'].includes(
          reason,
        )
          ? reason
          : 'OTHER'
      return 'runtime'
    }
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
      obs.phase = 'add-' + (i + 1)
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
    obs.phase = 'toggle'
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
    obs.phase = 'filter'
    await frame.getByRole('button', { name: '只看未完成' }).click()
    await boxes.nth(1).waitFor({ state: 'detached' })
    const kept = await second.evaluate((node) => node.isConnected)
    obs.remaining = kept ? ids[1] : ids[0]
    obs.phase = 'interaction'
    obs.serviceWorkers = page.context().serviceWorkers().length
    assert.equal(obs.serviceWorkers, 0)
    assert.equal(obs.apiCalls, 4)
    if (obs.pageError) throw Error('PAGE_ERROR')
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
