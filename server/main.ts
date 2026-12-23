import { replay } from './replay.ts'
import { cloudTrial } from './cloud.ts'
import { start, browserArgs } from './local.ts'
import { chromium } from 'playwright-core'

const archive = process.argv.includes('--archive')
const cloud = process.argv.includes('--cloud')
const open = process.argv.includes('--open')
const t1 = cloud && process.argv.includes('--t1')
const port = t1 ? 4405 : cloud ? 4404 : 4401

/** The paid trial requires an explicitly opened isolated browser. Ordinary demos stay offline. */
async function launch() {
  if (cloud && (!open || archive)) throw Error('请使用 npm run demo:cloud 打开云端体验。')
  let agent
  try {
    agent = cloud ? cloudTrial() : archive ? undefined : await replay()
  } catch (error) {
    if (!cloud) throw error
    throw Error('无法读取云端配置，请检查 .env.local 的 API_URL、MODEL 和 CD_API_KEY。')
  }
  const site = await start(port, undefined, agent)
  process.once('SIGTERM', () => void site.close())
  process.once('SIGINT', () => void site.close())
  if (!open) {
    console.log('Atom · 离线演示', site.url)
    return
  }
  try {
    const browser = await chromium.launchPersistentContext(
      t1 ? '.playwright/t1-studio' : cloud ? '.playwright/cloud' : '.playwright/archive',
      {
        headless: false,
        viewport: null,
        args: browserArgs(site.pin),
        executablePath: process.env.CHROME_BIN,
      },
    )
    browser.once('close', () => void site.close())
    try {
      if (agent?.browserKey)
        await browser.addCookies([
          {
            name: '__Host-atom-window',
            value: agent.browserKey,
            url: site.url,
            secure: true,
            httpOnly: true,
            sameSite: 'Strict',
          },
        ])
      const page = browser.pages()[0] ?? (await browser.newPage())
      const index = process.argv.indexOf('--draft')
      const draft = index >= 0 ? process.argv[index + 1] : undefined
      await page.goto(site.url + (t1 && !draft ? '#latest' : ''))
      if (cloud) {
        if (t1 && !draft) {
          await page
            .locator('.workspace, .createPage [role="alert"]')
            .first()
            .waitFor({ timeout: 12000 })
          if (!(await page.locator('.workspace').count()))
            throw Error('无法打开 T1 工作台，请检查本地数据库与模板。')
          console.log('Atom · T1 开发工作台 · 仅提交后调用云端模型 · 无累计次数上限', site.url)
          return
        }
        await page.getByText('云端体验', { exact: true }).waitFor({ timeout: 10000 })
        if (draft) {
          const editor = page.getByRole('textbox', { name: '应用需求' })
          if (!(await editor.inputValue())) await editor.fill(draft)
        }
        console.log('Atom · 云端体验已就绪 · 仅提交后调用云端模型 · 无累计次数上限', site.url)
      } else console.log(archive ? 'Atom · 归档预览' : 'Atom · 离线工作台 · 云端生成关闭', site.url)
    } catch (error) {
      await browser.close()
      throw error
    }
  } catch (error) {
    await site.close()
    throw error
  }
}
launch().catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
    console.info('本机端口 ' + port + ' 已占用。请切回已打开的工作台窗口，或关闭该窗口后再启动。')
    return
  }
  console.error(error instanceof Error ? error.message : '工作台启动失败')
  process.exitCode = 1
})
