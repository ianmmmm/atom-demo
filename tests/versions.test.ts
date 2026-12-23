import { assertBaseline } from '../web/projects.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'
import { setup, btn, ready, frame, submit } from './desk-fixture.ts'
import type { Project } from '../web/projects.ts'

const composer = (page: Page) => page.getByRole('textbox', { name: '继续对话' })
const version = (page: Page, n: number) =>
  page
    .locator('.projectTitle')
    .filter({ hasText: 'V' + n })
    .waitFor()
const read = (page: Page) =>
  page.evaluate(
    async () =>
      new Promise<Project>((resolve) => {
        const db = indexedDB.open('atom-studio')
        db.onsuccess = () => {
          const req = db.result.transaction('projects').objectStore('projects').get('current')
          req.onsuccess = () => {
            resolve(req.result)
            db.result.close()
          }
        }
      }),
  )
async function add(p: Page, title: string) {
  const app = frame(p)
  await app.locator('#title').fill(title)
  await app.locator('#add').click()
}
async function change(p: Page, goal: string) {
  await composer(p).fill(goal)
  await btn(p, '发送修改').click()
}
async function undo(p: Page) {
  p.once('dialog', (d) => d.accept())
  await btn(p, '撤销上次修改').click()
}
test('T9 • duplicate rows, concurrent input, undo after reload and branch from the restored baseline', async (t) => {
  const requests: string[] = []
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const { page, turns } = await setup(t, (config) => {
    const send = config.model.send
    config.model.send = async (body, signal) => {
      requests.push(body)
      if (requests.length === 7) await hold
      return send(body, signal)
    }
  })
  await submit(page, '待办清单')
  await ready(page)
  const app = frame(page),
    rows = app.locator('li:visible')
  await add(page, '甲')
  await add(page, '甲')
  await rows.first().locator('input').check()
  await rows.last().locator('button').click()
  await add(page, '乙')
  const v1 = await read(page)
  await composer(page).fill('显示未完成数量')
  await btn(page, '发送修改').evaluate((el) => {
    if (el instanceof HTMLElement) {
      el.click()
      el.click()
    }
  })
  await version(page, 2)
  assert.equal(await app.locator('#remaining').textContent(), '未完成 1')
  await app.locator('#only').check()
  assert.equal(await rows.count(), 1)
  await app.locator('#only').uncheck()
  const v2 = await read(page)
  assert.equal(v2.revision, 2)
  assert.equal(v1.item.id, v2.item.id)
  assert.notEqual(v1.status.taskId, v2.status.taskId)
  await change(page, '按标题搜索')
  await btn(page, '停止').waitFor()
  await add(page, '丙-LOCAL_ONLY')
  await rows.nth(2).waitFor()
  release()
  await version(page, 3)
  await app.locator('#search').fill('乙')
  assert.equal(await rows.count(), 1)
  await app.locator('#search').fill('')
  assert.equal(await rows.count(), 3)
  assert.equal(await app.locator('#remaining').textContent(), '未完成 2')
  const v3 = await read(page)
  assert.ok(v3.dataGeneration > v2.dataGeneration)
  await rows.nth(1).locator('button').click()
  await add(page, '丁')
  for (let n = 0; n < 60; n++) {
    if (JSON.stringify((await read(page)).data).includes('丁')) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.match(JSON.stringify((await read(page)).data), /丁/)
  await page.getByText('本机记录已确认', { exact: true }).waitFor()
  await page.reload()
  await version(page, 3)
  assert.equal(turns(), 9)
  await Promise.race([page.getByRole('alert').waitFor(), frame(page).locator('#title').waitFor()])
  assert.equal(await page.getByRole('alert').count(), 0, await page.locator('body').innerText())
  await undo(page)
  await version(page, 2)
  const restored = await read(page)
  assert.equal(restored.revision, 4)
  assert.throws(() => assertBaseline(restored, { ...restored, revision: v2.revision }), /更新/)
  assert.throws(
    () => assertBaseline(restored, { ...restored, dataGeneration: restored.dataGeneration - 1 }),
    /更新/,
  )
  assert.equal(restored.item.hash, v2.item.hash)
  assert.equal(await btn(page, '撤销上次修改').count(), 0)
  assert.equal(await app.locator('#search').count(), 0)
  assert.deepEqual(await rows.locator('span').allTextContents(), ['甲', '丙-LOCAL_ONLY', '丁'])
  assert.ok(await rows.first().locator('input').isChecked())
  assert.equal(turns(), 9)
  await change(page, '再显示已完成数量')
  await version(page, 4)
  const v4 = await read(page)
  assert.equal(v4.revision, 5)
  assert.equal(await app.locator('#search').count(), 0)
  assert.equal(await app.locator('#completed').textContent(), '已完成 1')
  assert.equal(await app.locator('#remaining').textContent(), '未完成 2')
  assert.equal(turns(), 12)
  for (const [i, r] of requests.entries()) {
    assert.doesNotMatch(r, /LOCAL_ONLY/)
    if (i < 3) continue
    const base = JSON.parse(JSON.parse(r).input[1].content).base
    assert.equal(base.code, i < 6 ? v1.item.code : v2.item.code)
    if (i >= 9) {
      assert.match(JSON.stringify(base.materials), /显示未完成数量/)
      assert.doesNotMatch(JSON.stringify(base.materials), /按标题搜索/)
    }
  }
  if (process.env.ATOM_STUDIO_EVIDENCE === '1')
    await page.screenshot({ path: 'validation/m1/versions.png' })
})

test('T9 • supported split edits, explicit send, rollback after reload without a new run', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, 'AA 分账器')
  await ready(page)
  await change(page, '增加 10% 服务费开关')
  await version(page, 2)
  const app = frame(page)
  async function amount(expected: string) {
    await app.locator('#amount').fill('120')
    await app.locator('#people').fill('4')
    await app.locator('#fee').check()
    await app.locator('#calc').click()
    assert.equal(await app.locator('#result').textContent(), expected)
  }
  await amount('33.00')
  await change(page, '把服务费改为 15%')
  await version(page, 3)
  await amount('34.50')
  await page.reload()
  await version(page, 3)
  await undo(page)
  await version(page, 2)
  await amount('33.00')
  assert.equal(turns(), 9)
})

test('S8 • same edit on two histories, local clear and exception never reach the model or change the old records', async (t) => {
  for (const fault of ['none', 'silent', 'throw']) {
    const requests: string[] = []
    const { page, turns } = await setup(
      t,
      (c) => {
        const send = c.model.send
        c.model.send = async (body, signal) => {
          requests.push(body)
          return send(body, signal)
        }
      },
      fault === 'throw' ? ['sample crash'] : [],
    )
    await submit(page, '待办清单')
    await ready(page)
    const marker = fault === 'none' ? 'LOCAL_OK' : 'LOCAL_FAIL'
    await add(page, marker)
    await page.getByText('本机记录已确认', { exact: true }).waitFor()
    const before = await read(page)
    await page.addInitScript(
      ({ mode, slot }) => {
        if (
          location.hostname.startsWith(slot + '.') ||
          !location.pathname.startsWith('/shell/') ||
          !localStorage.getItem('todos')?.includes('LOCAL_FAIL')
        )
          return
        // Fault injection in the new document only, after its own storage has been seeded.
        const append = document.createElement
        document.createElement = function (tag: string) {
          const element = append.call(document, tag)
          if (tag === 'script') {
            localStorage.clear()
            if (mode === 'throw')
              setTimeout(() => {
                throw Error('sample crash')
              }, 0)
          }
          return element
        } as typeof document.createElement
      },
      { mode: fault, slot: before.slot },
    )
    await change(page, '显示未完成数量')
    if (fault === 'none') {
      await version(page, 2)
      await frame(page).getByText(marker).waitFor()
    } else {
      await page.getByRole('alert').filter({ hasText: '保留 V1' }).waitFor()
      assert.deepEqual(await read(page), before)
    }
    assert.equal(turns(), 6)
    assert.doesNotMatch(requests.join(''), /LOCAL_OK|LOCAL_FAIL|sample crash/)
  }
})

test('M1-11 • cancel in the check, then abort a write and an undo, without consuming the previous version', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  await change(page, '显示未完成数量')
  await version(page, 2)
  const old = await read(page)
  let release!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/claim',
    async (route) => {
      await hold
      await route.continue()
    },
    { times: 1 },
  )
  const pending = page.waitForRequest('**/claim')
  await change(page, '按标题搜索')
  await pending
  const stopped = page.waitForResponse('**/cancel')
  await btn(page, '停止').click()
  release()
  await stopped
  await page.getByRole('alert').filter({ hasText: '已停止' }).waitFor()
  assert.deepEqual(await read(page), old)
  const fail = async () =>
    page.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (v, k) {
        if (k === 'current') {
          IDBObjectStore.prototype.put = put
          throw Error('模拟写入失败')
        }
        return put.call(this, v, k)
      }
    })
  await fail()
  await change(page, '按标题搜索')
  await page.getByRole('alert').filter({ hasText: '模拟写入失败' }).waitFor()
  await frame(page).locator('#remaining').waitFor()
  assert.deepEqual(await read(page), old)
  assert.equal(await composer(page).inputValue(), '按标题搜索')
  await fail()
  await undo(page)
  await page.getByRole('alert').filter({ hasText: '模拟写入失败' }).waitFor()
  await frame(page).locator('#remaining').waitFor()
  assert.deepEqual(await read(page), old)
  await undo(page)
  await version(page, 1)
  assert.equal(turns(), 11)
})

test('M1-09 • clarification reuses the edit task and preserves its original baseline', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  await change(page, '修改一下')
  await page.getByText('Agent 提问', { exact: true }).waitFor()
  await composer(page).fill('显示未完成数量')
  await btn(page, '发送补充').click()
  await version(page, 2)
  assert.equal((await read(page)).status.taskRemaining, 4)
  assert.equal(turns(), 7)
})

test('M1-11 • interruption during the second launch restores only the committed pointer', async (t) => {
  const { page, turns } = await setup(t)
  await submit(page, '待办清单')
  await ready(page)
  await add(page, '仅本机')
  await page.getByText('本机记录已确认', { exact: true }).waitFor()
  const before = await read(page)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let observed!: () => void
  const reviewing = new Promise<void>((resolve) => {
    observed = resolve
  })
  let launches = 0
  await page.route('**/shell/*', async (route) => {
    if (++launches === 2) {
      observed()
      await held
    }
    await route.continue()
  })
  await change(page, '显示未完成数量')
  await reviewing
  const reload = page.reload({ waitUntil: 'domcontentloaded' })
  await reload
  release()
  await frame(page).getByText('仅本机').waitFor()
  assert.equal(turns(), 6)
  assert.deepEqual(await read(page), before)
})

test('M1-09/12 • mobile edit, review, undo and disabled second undo', async (t) => {
  const { page, turns } = await setup(t)
  await page.setViewportSize({ width: 390, height: 844 })
  await submit(page, 'AA 分账器')
  await ready(page)
  await btn(page, '继续修改').click()
  await btn(page, '增加 10% 服务费开关').click()
  assert.equal(turns(), 3)
  await btn(page, '发送修改').click()
  await version(page, 2)
  await frame(page).locator('#fee').waitFor()
  await btn(page, '继续修改').click()
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    for (const title of ['撤销上次修改', '发送修改']) {
      const box = await btn(page, title).boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 844)
    }
    if (width === 390 && process.env.ATOM_STUDIO_EVIDENCE === '1')
      await page.screenshot({ path: 'validation/m1/versions-mobile.png' })
  }
  await undo(page)
  await version(page, 1)
  assert.equal(await frame(page).locator('#fee').count(), 0)
  await btn(page, '继续修改').click()
  assert.equal(await btn(page, '撤销上次修改').count(), 0)
  assert.equal(turns(), 6)
})
