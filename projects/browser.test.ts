import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { auth, unifiedFixture } from './tests/unified-fixture.ts'
import { Versions } from './versions.ts'
import { Background, browserId } from './background.ts'
import { digest } from '../server/agent/guard.ts'
import { hostedAgent } from '../server/cloud.ts'
import { response } from '../tests/agent-fixture.ts'
import { create, fakeEnv } from './tests/wire.ts'
import { chromium, type Page } from 'playwright-core'
import {
  database,
  offlineService,
  bookGoal,
  bookEdit,
  firstBook,
  editBook,
  unavailable,
} from './tests/wire.ts'
import { ProjectService } from './service.ts'
import { createProjectApi } from './api.ts'
import { mountSite } from './site.ts'
import { sampleConfig } from './sample.ts'
import { compare } from './web/diff.ts'

test('B1-04 • diff reconstructs both file revisions including line endings and large edits', () => {
  for (const [left, right] of [
    ['a\nb\nc', 'a\nx\nc'],
    ['a\n', 'a'],
    ['', 'new'],
    ['a\r\n', ''],
    ['a\n'.repeat(1024), 'b\n'.repeat(1024)],
  ] as const) {
    const rows = compare(left, right)
    assert.equal(
      rows
        .filter((r) => r.old)
        .map((r) => r.text)
        .join(''),
      left,
    )
    assert.equal(
      rows
        .filter((r) => r.next)
        .map((r) => r.text)
        .join(''),
      right,
    )
  }
})

/** Inject the real API and production assets into a fresh HTTPS context, without a listening port. */
async function workbench(t: TestContext, service: ProjectService, drop = false) {
  const host = 'atom.test'
  const api = createProjectApi(
    host,
    service,
    service.background
      ? new Versions(service.store, service.background.reviewer ?? 'browser')
      : undefined,
  )
  mountSite(api, !!service.background)
  t.after(async () => api.close())
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  t.after(async () => browser.close())
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8500)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let posts = 0
  await context.route('**/*', async (route) => {
    const req = route.request(),
      url = new URL(req.url())
    if (url.hostname !== host) return route.abort()
    const headers = await req.allHeaders()
    const result = await api.inject({
      method: req.method() as 'GET' | 'POST',
      url: url.pathname,
      headers: { ...headers, host },
      payload: req.postData() ?? undefined,
    })
    if (result.statusCode >= 400)
      console.log(url.pathname, result.statusCode, result.body.slice(0, 100))
    if (url.pathname === '/api/b1/requests' && req.method() === 'POST') {
      posts++
      if (drop) {
        drop = false
        return route.abort()
      }
    }
    await route.fulfill({
      status: result.statusCode,
      headers: Object.fromEntries(Object.entries(result.headers).map(([k, v]) => [k, String(v)])),
      body: result.rawPayload,
    })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const card = (n: number) => page.locator('.card').filter({ hasText: '草稿 ' + n })
  return { page, button, card, errors, host, posts: () => posts }
}

test('B1-04 • desktop and mobile workbench use real storage with disclosed fixture calls', async (t) => {
  const { db, store } = await database()
  t.after(async () => db.close())
  const { page, button, card, errors, host, posts } = await workbench(
    t,
    new ProjectService(store, sampleConfig()),
    true,
  )
  const capture = async (name: string) => {
    if (process.env.B1_CAPTURE === '1') await page.screenshot({ path: 'build/b1-' + name + '.png' })
  }
  try {
    await page.goto('https://' + host)
    await button('填入待办清单示例').click()
    await capture('home')
    await button('发送').click()
    await card(1).waitFor()
    await page.locator('.listing').waitFor()
    assert.equal(posts(), 1)
    assert.equal(await page.locator('.branch button').count(), 5)
    await button('显示已完成的任务数量').click()
    await button('发送').click()
    await card(2).waitFor()
    await button('变更 1').click()
    await page.locator('.plus').filter({ hasText: '已完成' }).waitFor()
    await capture('desk')
    await page.getByLabel('继续对话').fill('改成蓝色主题')
    await card(1).click()
    await button('回到最新').waitFor()
    assert.equal(await button('发送').isDisabled(), true)
    assert.equal(await page.getByLabel('继续对话').inputValue(), '改成蓝色主题')
    await button('回到最新').click()
    await button('发送').click()
    await card(3).waitFor()
    await page.reload()
    await card(3).waitFor()
    assert.equal(posts(), 3)
    await page.getByText('我的项目').click()
    await page.locator('.recent a').click()
    await card(2).waitFor()
    for (const width of [1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 820 })
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth))
      if (width === 390) {
        await page.reload()
        await card(3).waitFor()
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        )
        await capture('mobile')
        assert.ok(await button('发送').isVisible())
        assert.ok(
          await card(3).evaluate(
            (el) =>
              el.getBoundingClientRect().bottom <=
              el.closest('.log')!.getBoundingClientRect().bottom + 1,
          ),
        )
      }
    }
    await card(2).click()
    await button('回到最新').waitFor()
    await page.getByLabel('切换文件').selectOption('server/api.ts')
    await page.getByText('export', { exact: true }).first().waitFor()
    await capture('source')
    await button('对话').click()
    assert.equal(await button('发送').isDisabled(), true)
    assert.deepEqual(errors, [])
    assert.equal(posts(), 3)
  } catch (e) {
    console.log(errors, (await page.locator('body').innerText()).slice(0, 680))
    await capture('error')
    throw e
  }
})

test('B1-05 • offline HTTP fixture: clarify, save, fail safely, manually retry, reload and compare', async (t) => {
  const { db, store } = await database()
  t.after(async () => db.close())
  const { service, requests } = await offlineService(store, [
    ...firstBook,
    unavailable,
    ...editBook,
  ])
  const { page, button, card, errors, host, posts } = await workbench(t, service)
  await page.goto('https://' + host)
  await page.getByText('云端模型 · 发送可能计费').waitFor()
  await page.getByLabel('应用需求').fill('用 Python 实现。' + bookGoal)
  await button('发送').click()
  await page.getByLabel('补充回答').fill('使用 React + TypeScript + Node.js')
  assert.equal(requests.length, 0)
  await button('发送').click()
  await card(1).waitFor()
  await page.locator('.listing').waitFor()
  assert.equal(await page.locator('.branch button').count(), 5)
  await page.getByLabel('继续对话').fill(bookEdit)
  await button('发送').click()
  await page.getByText(/未保存新草稿/).waitFor()
  assert.equal(requests.length, 5)
  assert.equal(await card(1).getAttribute('aria-pressed'), 'true')
  await button('重新尝试').click()
  await card(2).waitFor()
  await page.reload()
  await card(2).waitFor()
  await card(1).click()
  await button('回到最新').waitFor()
  assert.equal(await button('发送').isDisabled(), true)
  await button('回到最新').click()
  await button('变更 1').click()
  await page.locator('.plus').filter({ hasText: '已读' }).first().waitFor()
  assert.equal(await page.locator('.log article').count(), 4)
  assert.equal(await page.locator('.log .card').count(), 2)
  await page.locator('.steps summary').last().click()
  await page
    .getByText(/工程源码共/)
    .last()
    .waitFor()
  assert.equal(posts(), 4)
  assert.equal(requests.length, 9)
  assert.deepEqual(errors, [])
})

test(
  'M3-06 • repair a missing npm version by changing only package.json',
  {
    skip: process.env.M3_REGISTRY_TEST !== '1',
  },
  async (t) => {
    const { db, worker, service, requests, builds } = await unifiedFixture({
      publicGeneration: true,
      choose: () => 'react-ts-v1',
      browserSource: `import {clsx} from 'clsx'
      export default function App(){return <p className={clsx("ready", "pinned")}>Version check</p>}`,
      browserManifest: {
        initial: '{"dependencies":{"clsx":"^99999.0.0"}}',
        repair: '{"dependencies":{"clsx":"2.1.0"}}',
      },
    })
    const { page, button, host, errors } = await workbench(t, service)
    t.after(async () => db.close())
    worker.start()
    await page.goto('https://' + host)
    await page.getByLabel('应用需求').fill('使用 React 和 clsx 2.1.0 显示版本测试')
    await button('发送').click()
    const preview = page.frameLocator('iframe').locator('p.ready.pinned')
    await preview.waitFor({ timeout: 40000 })
    assert.equal(requests.length, 6)
    assert.match(requests[3]!.check?.diagnostic ?? '', /^NPM_VERSION clsx/)
    assert.deepEqual(requests[5]!.check?.resolved, { clsx: '2.1.0' })
    await button('采用为 V1').click()
    await button('确认采用').click()
    await page.getByText('V1 · 正式使用').waitFor()
    await page.reload()
    await preview.waitFor()
    await button('源码').click()
    await page.locator('.branch button[title="package.json"]').click()
    await page.locator('.listing').filter({ hasText: '2.1.0' }).waitFor()
    assert.deepEqual(builds, [])
    assert.equal(requests.length, 6)
    assert.deepEqual(errors, [])
  },
)

test('B3-04 • leave while a synthetic model is pending, reopen React preview and adopt without regeneration', async (t) => {
  const { db, store } = await database('background')
  t.after(async () => db.close())
  const token = await store.session()
  const steps = create('react-ts-v1', [
    {
      path: 'client/App.tsx',
      source:
        "import {useState} from 'react'; export default function App(){const [n,set]=useState(0);return <button onClick={()=>set(n+1)}>Count {n}</button>}",
    },
  ])
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const config = hostedAgent(fakeEnv, async (_url, options) => {
    await gate
    const state = JSON.parse(JSON.parse(String(options?.body)).input[0].content)
    const reply = steps[calls++]!(state)
    assert(!(reply instanceof Response))
    return Response.json(response(reply[0], reply[1], calls))
  })
  const background = new Background(store, config, browserId(digest(token)))
  const { page, button, errors, host, posts } = await workbench(
    t,
    new ProjectService(store, undefined, undefined, background),
  )
  const url = 'https://' + host
  await page.goto(url)
  await page.getByText(/本浏览器授权标识/).waitFor()
  assert.equal(await button('发送').count(), 0)
  await page.context().addCookies([
    {
      name: '__Host-atom-b1',
      value: token,
      url,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
  ])
  await page.reload()
  await page.getByLabel('应用需求').fill('使用 React 做一个计数器')
  await button('发送').click()
  await page.getByText(/正在请求模型/).waitFor()
  assert.equal(await page.getByText(/可以离开|稍后从最近项目/).count(), 0)
  await page.getByText('我的项目').click()
  await page.getByText('后台生成中').waitFor()
  await page.reload()
  await page.getByText('后台生成中').waitFor()
  release()
  await page.getByText('草稿 1').click()
  const frame = page.frameLocator('iframe')
  await frame.getByText('Count 0').click()
  await frame.getByText('Count 1').waitFor()
  await button('采用为 V1').click()
  await button('确认采用').click()
  await page.getByText('V1 · 正式使用').waitFor()
  await page.reload()
  await frame.getByText('Count 0').waitFor()
  assert.equal(posts(), 1)
  assert.equal(calls, 4)
  assert.deepEqual(errors, [])
})

/** Check the unified composer before the first submission and when returning from a project. */
async function checkHome(page: Page) {
  await page.getByLabel('应用需求').waitFor()
  assert.equal(await page.getByRole('group', { name: '项目运行方式' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: /^(智能选择|纯前端|全栈)/ }).count(), 0)
  assert.doesNotMatch(
    await page.locator('main').innerText(),
    /智能选择|可以离开|技术栈|自定义后端|需人工审核|内置接口支持|预览内状态/,
  )
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.B1_CAPTURE === '1') {
    const width = page.viewportSize()?.width
    const recent = await page.getByRole('heading', { name: '最近项目' }).count()
    await page.screenshot({ path: `build/home-${width}-${recent}.png` })
  }
}

test('B3-05-01 • a single workspace handles both runtimes, trial isolation, version recovery and reopen', async (t) => {
  const { db, store, token, owner, calls, builds, worker, service, requests } =
    await unifiedFixture()
  const { page, button, errors, host, posts } = await workbench(t, service)
  t.after(async () => db.close())
  worker.start()
  const url = 'https://' + host
  await page.context().addCookies([
    {
      name: '__Host-atom-b1',
      value: token,
      url,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
  ])
  await page.goto(url)
  await checkHome(page)
  await page.getByLabel('应用需求').fill('做一个云端库存台账')
  await button('发送').click()
  const pending = page.getByText(/等待操作员审核源码/)
  await pending.waitFor()
  assert.deepEqual(requests[0]!.allowed, ['static-js-v1', 'react-ts-v1', 'atom-react-node-v1'])
  const project = page.url().split('#')[1]!
  assert.equal(builds.length, 0)
  await page.reload()
  await pending.waitFor()
  await page.getByText('我的项目').click()
  await page.getByText('待审核').waitFor()
  await checkHome(page)
  await page.getByLabel('应用需求').fill('用 React 做一个纯前端展示页')
  await button('发送').click()
  const frame = page.frameLocator('iframe')
  await frame.getByText('Browser fixture').waitFor()
  assert.equal(builds.length, 0)
  await page.getByText('我的项目').click()
  await page.getByText('待审核').click()
  await pending.waitFor()
  async function approve() {
    const run = (await store.timeline(owner, project, 0)).active!.runId
    const task = await worker.review(auth, { run })
    assert(task.source)
    await worker.review(auth, { run, turn: task.turn, hash: task.source.inputHash, approved: true })
  }
  await approve()
  await frame.getByText('Items 0').click()
  await frame.getByText('Items 1').waitFor()
  await button('采用为 V1').click()
  await page.getByLabel('同时采用云端草稿数据').uncheck()
  await button('确认采用').click()
  await page.getByText('V1 · 正式使用').waitFor()
  await frame.getByText('Items 0').click()
  await frame.getByText('Items 1').waitFor()
  await page.reload()
  await frame.getByText('Items 1').waitFor()
  await page.getByLabel('继续对话').fill('调整排版，保留数据')
  await button('发送').click()
  await pending.waitFor()
  await approve()
  await button('采用为 V2').click()
  await button('确认采用').click()
  await page.getByText('V2 · 正式使用').waitFor()
  await page.getByText('V1 · 历史版本').click()
  await button('恢复到此版本').click()
  await button('确认恢复').click()
  await page.getByText('V3 · 正式使用').waitFor()
  await page.reload()
  await frame.getByText('Items 1').waitFor()
  assert.equal(posts(), 3)
  assert.equal(builds.length, 2)
  assert.equal(calls.length, 11)
  assert.deepEqual(errors, [])
})

test('B3-05-02 • automatic selection on mobile, preview JS, then reopen pending Node review', async (t) => {
  const { db, service, worker, token, builds, requests } = await unifiedFixture()
  const { page, button, host, errors } = await workbench(t, service)
  t.after(async () => db.close())
  worker.start()
  const url = 'https://' + host
  await page.context().addCookies([
    {
      name: '__Host-atom-b1',
      value: token,
      url,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
  ])
  await page.setViewportSize({ width: 375, height: 790 })
  await page.goto(url)
  await checkHome(page)
  await page.getByLabel('应用需求').fill('用原生 JS 做一个简单页面')
  await button('发送').click()
  await button('应用').click()
  await page.frameLocator('iframe').getByText('JS fixture').waitFor()
  assert.deepEqual(requests[0]!.allowed, ['static-js-v1'])
  await page.getByText('我的项目').click()
  await checkHome(page)
  await page.getByLabel('应用需求').fill('做一本清单，数据必须保存在云端')
  await button('发送').click()
  const review = page.getByText(/等待操作员审核源码/)
  await review.waitFor()
  assert.deepEqual(requests[4]!.allowed, ['atom-react-node-v1'])
  await page.reload()
  await review.waitFor()
  await page.getByRole('status').getByText('React + Node.js').waitFor()
  assert.equal(builds.length, 0)
  assert.deepEqual(errors, [])
})

test('B3-05-03 • managed data actions, cancellation, reopen, edit and restore use the real Node handler', async (t) => {
  const { db, service, worker, token, builds, requests } = await unifiedFixture({
    managed: 'direct',
  })
  const { page, button, host, errors } = await workbench(t, service)
  t.after(async () => db.close())
  worker.start()
  const url = 'https://' + host
  await page.context().addCookies([
    {
      name: '__Host-atom-b1',
      value: token,
      url,
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
    },
  ])
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(url)
  await page.getByLabel('应用需求').fill('做一个清单，数据需要保存在云端')
  await button('发送').click()
  const frame = page.frameLocator('iframe')
  await frame.getByText('Items 0').click()
  await frame.getByText('Items 1').waitFor()
  await page.getByText(/数据自动保存到云端草稿/).waitFor()
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    const theme = await page.evaluate(() => {
      return {
        root: getComputedStyle(document.querySelector('#root')!).backgroundColor,
        header: getComputedStyle(document.querySelector('header')!).backgroundColor,
        desk: getComputedStyle(document.querySelector('.desk')!).backgroundColor,
        text: getComputedStyle(document.querySelector('.section-title')!).color,
      }
    })
    assert.equal(theme.desk, theme.root)
    assert.equal(theme.header, theme.root)
    assert.equal(theme.root, scheme === 'dark' ? 'rgb(21, 25, 35)' : 'rgb(255, 255, 255)')
    assert.equal(theme.text, scheme === 'dark' ? 'rgb(237, 242, 255)' : 'rgb(23, 30, 50)')
  }
  await page.reload()
  await frame.getByText('Items 1').waitFor()
  await button('采用为 V1').click()
  assert(await page.getByLabel('同时采用云端草稿数据').isChecked())
  await button('确认采用').click()
  await page.getByText('V1 · 正式使用').waitFor()
  await frame.getByText('Items 1').click()
  await page.getByRole('dialog').getByText(/Paper/).waitFor()
  await button('取消写入').click()
  await page.getByText('已取消，正式数据未改动。').waitFor()
  await page.reload()
  await frame.getByText('Items 1').click()
  await button('确认写入').click()
  await frame.getByText('Items 2').waitFor()
  await page.reload()
  await frame.getByText('Items 2').waitFor()
  assert.equal(requests.length, 4)
  await page.getByLabel('继续对话').fill('优化布局，保留原有功能')
  await button('发送').click()
  await button('采用为 V2').click()
  await button('确认采用').click()
  await page.getByText('V2 · 正式使用').waitFor()
  await page.getByText('V1 · 历史版本').click()
  await button('恢复到此版本').click()
  await button('确认恢复').click()
  await page.getByText('V3 · 正式使用').waitFor()
  await page.reload()
  await frame.getByText('Items 2').waitFor()
  assert.equal(requests.length, 7)
  assert.deepEqual(builds, [])
  assert.deepEqual(errors, [])
})

test('M3 • anonymous user retries a failed Christmas game by typing after refresh', async (t) => {
  const { db, service, worker, requests } = await unifiedFixture({
    publicGeneration: true,
    rejectedWrites: 2,
    choose: () => 'react-ts-v1',
  })
  const { page, button, host, errors, posts } = await workbench(t, service)
  t.after(async () => db.close())
  worker.start()
  await page.goto('https://' + host)
  const goal = '做一个圣诞小游戏'
  await page.getByLabel('应用需求').fill(goal)
  await button('发送').click()
  await button('重新尝试').waitFor({ timeout: 16000 })
  await page.reload()
  await page.locator('.steps summary').click()
  await page.getByText('本次未写入，已请求模型修复').waitFor()
  assert.equal(await page.locator('.step-error').count(), 2)
  const details = await page.locator('.steps').innerText()
  assert.match(details, /写入文件/)
  assert.match(details, /lucide-react\/icons/)
  assert.match(details, /client\/App.tsx · 第 2 行/)
  assert(!details.includes('未完成工具调用'))
  await page.getByLabel('继续对话').fill('重试任务')
  await button('发送').click()
  await page.frameLocator('iframe').getByText('Browser fixture').waitFor({ timeout: 16000 })
  assert.equal(posts(), 2)
  assert.equal(requests[3]!.input.goal, goal)
  assert.equal(requests[3]!.input.recentAttempts?.[0]?.failure?.code, 'IMPORT_DENIED')
  assert.deepEqual(errors, [])
})

test(
  'M3-05 • real npm packages render, respond and reopen after adoption',
  {
    skip: process.env.M3_REGISTRY_TEST !== '1',
  },
  async (t) => {
    const { db, service, worker, calls, builds } = await unifiedFixture({
      publicGeneration: true,
      choose: () => 'react-ts-v1',
      browserSource: `import {useState} from 'react'
      import {Snowflake} from 'lucide-react'
      import {clsx} from 'clsx'
      export default function App(){
        const [n,set]=useState(0)
        return <button className={clsx('snow',n>0 && 'clicked')} onClick={()=>set(n+1)}><Snowflake/>Snow {n}</button>
      }`,
    })
    const { page, button, host, errors, posts } = await workbench(t, service)
    t.after(async () => db.close())
    worker.start()
    await page.goto('https://' + host)
    await page.getByLabel('应用需求').fill('用 React 做一个雪花计数按钮')
    await button('发送').click()
    const frame = page.frameLocator('iframe')
    const icon = frame.locator('button.snow svg')
    await icon.waitFor({ timeout: 40000 })
    await icon.click()
    await frame.locator('button.clicked').filter({ hasText: 'Snow 1' }).waitFor()
    await button('采用为 V1').click()
    await button('确认采用').click()
    await page.getByText('V1 · 正式使用').waitFor()
    await page.reload()
    await icon.waitFor()
    assert.equal(posts(), 1)
    assert.equal(calls.length, 4)
    assert.deepEqual(builds, [])
    assert.deepEqual(errors, [])
  },
)

test(
  'M3-07 • dependency upgrade, restore V1 as V3, then edit from the restored lock',
  {
    skip: process.env.M3_REGISTRY_TEST !== '1',
  },
  async (t) => {
    const { db, worker, service, requests } = await unifiedFixture({
      publicGeneration: true,
      choose: () => 'react-ts-v1',
      browserSource: `import {clsx} from 'clsx'
      export default function App(){return <p className={clsx('test','ready')}>Pinned</p>}`,
      browserManifest: {
        initial: '{"dependencies":{"clsx":"2.1.0"}}',
        repair: '{"dependencies":{"clsx":"2.1.0"}}',
        upgrade: '{"dependencies":{"clsx":"2.1.1"}}',
      },
    })
    const { page, button, host, errors, posts } = await workbench(t, service)
    t.after(async () => db.close())
    worker.start()
    await page.goto('https://' + host)
    const build = async (goal: string, version: number) => {
      await page.getByLabel(version === 1 ? '应用需求' : '继续对话').fill(goal)
      await button('发送').click()
      await button('采用为 V' + version).click({ timeout: 30000 })
      await button('确认采用').click()
      await page.getByText('V' + version + ' · 正式使用').waitFor()
      await page.frameLocator('iframe').locator('p.test.ready').waitFor()
    }
    const lock = async (version: string) => {
      await button('源码').click()
      await page.locator('.branch button[title="atom-lock.json"]').click()
      await page.locator('.listing').filter({ hasText: 'sha512-' }).waitFor()
      assert.ok((await page.locator('.listing').innerText()).includes(version))
      await button('预览').click()
    }
    await build('用 React 和 clsx 2.1.0 显示段落', 1)
    await lock('2.1.0')
    await build('升级 clsx', 2)
    await lock('2.1.1')
    const count = requests.length
    await page.getByText('V1 · 历史版本').click()
    await button('恢复到此版本').click()
    await button('确认恢复').click()
    await page.getByText('V3 · 正式使用').waitFor()
    await page.reload()
    await lock('2.1.0')
    assert.equal(requests.length, count)
    await build('修改排版，保留版本', 4)
    assert.deepEqual(requests[count]!.baseVersions, { clsx: '2.1.0' })
    assert.deepEqual(requests.at(-1)!.check?.resolved, { clsx: '2.1.0' })
    await lock('2.1.0')
    assert.equal(posts(), 3)
    assert.deepEqual(errors, [])
  },
)
