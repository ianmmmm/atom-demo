import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright-core'
import { start, browserArgs } from '../server/local.ts'
import { wrap, type Sample } from '../shared/contracts.ts'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const sample = (id: string, code: string): Sample => ({
  id,
  code,
  title: id,
  description: '测试专用',
  hash: digest(code),
})

test('S5 • exact bytes, size and UTF-8', () => {
  assert.notEqual(digest(wrap('中文\r\n')), digest(wrap('中文\n')))
  for (const input of ['   ', '\uD800', '中'.repeat(22000)]) assert.throws(() => wrap(input))
})

test('S5/S6 • hostile inputs, bounded stalls and recovery', async (t) => {
  const site = await start(0, [
    sample(
      'network',
      `
      const sink='https://sink.localhost:'+location.port+'/check'
      let denied=false
      try {parent.document.title='blocked'} catch {denied=true}
      fetch(sink).catch(()=>{})
      const form=document.createElement('form'); form.action=sink
      const trigger=document.createElement('button');trigger.textContent='外发表单'
      form.append(trigger);root.append(form)
      try {top.location.href=sink} catch {}
      root.prepend(denied?'隔离':'异常')`,
    ),
    sample(
      'slow',
      'const end=performance.now()+5700;while(performance.now()<end){};root.textContent="late"',
    ),
    sample('broken', 'throw Error("DO_NOT_FORWARD")'),
    sample('flood', 'for(let n=0;n<150;n++)parent.postMessage({kind:"noise"},"*")'),
    sample(
      'quota',
      'root.innerHTML="<button>确认</button><button>写入</button>";root.onclick=(e)=>localStorage.setItem("k",e.target.textContent==="确认"?"retained":"X".repeat(66000))',
    ),
    sample(
      'burst',
      'root.textContent="合成样本";for(let i=0;i<150;i++)localStorage.setItem("k",String(i))',
    ),
    sample('healthy', 'root.textContent="恢复成功"'),
  ])
  let sink = 0
  site.app.server.on('request', (req) => {
    if (req.headers.host?.startsWith('sink.')) sink++
  })
  const browser = await chromium.launch({
    args: browserArgs(site.pin),
    executablePath: process.env.CHROME_BIN,
  })
  t.after(async () => {
    await browser.close()
    await site.close()
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(8500)
  await page.goto(site.url)
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const phase = (state: string) => page.locator('[data-phase="' + state + '"]').waitFor()
  const app = page.frameLocator('iframe[title="应用预览"]')
  await t.test('S5 • bind parent, document nonce, hash and a single delivery', async () => {
    const code = wrap('root.textContent+="中文✓"\r\n')
    const origin = site.url.replace('desk.', 'b'.repeat(32) + '.preview.').slice(0, -1)
    const url = origin + '/shell/' + digest(code)
    const result = await page.evaluate(
      async ({ origin, url, code }) => {
        const frames = [0, 1, 2].map(() => {
          const frame = document.createElement('iframe')
          const signal = new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('handshake timeout')), 1800)
            window.addEventListener('message', (e: MessageEvent) => {
              if (e.source !== frame.contentWindow || e.origin !== origin || e.data.kind !== 'hello')
                return
              clearTimeout(timer)
              resolve(e.data.nonce)
            })
          })
          frame.src = url
          document.body.append(frame)
          return { frame, signal }
        })
        const one = frames[0]!,
          two = frames[1]!,
          three = frames[2]!
        const [first, second, third] = await Promise.all([one.signal, two.signal, three.signal])
        for (const [child, nonce, script] of [
          [one, first, code],
          [one, first, code],
          [two, second, code + ' '],
          [two, second, code],
          [three, first, code],
        ] as const) {
          child.frame.contentWindow!.postMessage({ kind: 'run', nonce, script }, origin)
        }
        return { third }
      },
      { origin, url, code },
    )
    const frames = page.frames().filter((f) => f.url() === url)
    assert.equal(frames.length, 3)
    await frames[0]!.getByText('中文✓', { exact: true }).waitFor()
    await frames[0]!.evaluate(
      ({ origin, nonce, script }) => {
        parent.frames[2]!.postMessage({ kind: 'run', nonce, script }, origin)
      },
      { origin, nonce: result.third, script: code },
    )
    await page.waitForTimeout(120)
    assert.deepEqual(await Promise.all(frames.map((f) => f.locator('#app').textContent())), [
      '中文✓',
      '',
      '',
    ])
    await page.reload()
  })
  await t.test('S5 • controlled sink receives no fetch, form or top navigation', async () => {
    await page.reload()
    const violations = new Set<string>()
    page.on('console', (msg) => {
      for (const rule of ['connect-src', 'form-action'])
        if (msg.text().includes(rule)) violations.add(rule)
    })
    await click('network')
    await app.getByText('隔离').waitFor()
    await app.getByText('外发表单').click()
    await phase('failed')
    await page.getByText('预览页面发生跳转').waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
    assert.deepEqual([...violations].sort(), ['connect-src', 'form-action'])
    await page.waitForTimeout(250)
    assert.equal(page.url(), site.url)
    assert.equal(sink, 0)
    const sinkPage = await browser.newPage()
    await sinkPage
      .goto(site.url.replace('desk.', 'sink.') + 'check', { timeout: 2500 })
      .catch((error) => {
        if (!String(error).includes('ERR_HTTP_RESPONSE_CODE_FAILURE')) throw error
      })
    await sinkPage.close()
    assert.ok(sink > 0, 'sink must be reachable in the positive control')
  })
  await t.test('S6 • error, invalid messages and large storage evict only that instance', async () => {
    for (const id of ['broken', 'flood', 'quota']) {
      await click(id)
      if (id === 'quota') {
        await phase('ready')
        await app.getByText('确认').click()
        await page.getByText('本机记录已确认').waitFor()
        await app.getByText('写入').click()
      }
      await phase('failed')
      assert.equal(await page.locator('iframe').count(), 0)
      assert.doesNotMatch(await page.locator('body').innerText(), /DO_NOT_FORWARD/)
    }
    await click('quota')
    await phase('failed')
    const retained = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const req = indexedDB.open('atom-archive')
          req.onsuccess = () => {
            const list = req.result.transaction('backups').objectStore('backups').getAll()
            list.onsuccess = () => {
              req.result.close()
              resolve(list.result.flatMap((item) => item.data))
            }
            list.onerror = () => reject(list.error)
          }
        }),
    )
    assert.deepEqual(retained, [['k', 'retained']])
  })
  await t.test('S6 • cap well-formed storage notifications', async () => {
    await click('burst')
    await phase('failed')
    await page.getByText('预览消息过多').waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
  })
  await t.test('S6 • reject late success, reopen read-only, start a clean instance', async () => {
    const start = Date.now()
    await click('slow')
    await phase('failed')
    const stopped = Date.now()
    await page.getByText('启动超时，已停止接收结果').waitFor()
    await click('查看只读代码')
    assert.match(await page.locator('pre').innerText(), /5700/)
    await page.waitForTimeout(950)
    await phase('failed')
    const recoveryStart = Date.now()
    await page.reload()
    await page.getByRole('button', { name: 'healthy', exact: true }).waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
    await click('healthy')
    await phase('ready')
    await app.getByText('恢复成功').waitFor()
    console.info({ timeoutObservedMs: stopped - start, reopenMs: Date.now() - recoveryStart })
  })
})
