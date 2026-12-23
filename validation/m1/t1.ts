import { parseEnv } from 'node:util'
import { readFileSync, writeFileSync } from 'node:fs'
import { chromium, type Page } from 'playwright-core'
import { start, browserArgs } from '../../server/local.ts'
import { replay } from '../../server/replay.ts'
import { examples } from '../../shared/replay.ts'
import { digest, ensure, Fault } from '../../server/agent/guard.ts'
import { decode, envelope, responsesModel, type Model } from '../../server/agent/model.ts'
import { maxOutput } from '../../server/agent/context.ts'
import type { AgentConfig } from '../../server/agent/service.ts'
import type { RunStatus } from '../../web/runs.ts'

const mode = process.argv[2] ?? '--offline'
const live = mode === '--authorized-t1-retry'
const offline = mode === '--offline'
const goal = offline ? examples[0].goal : '做 AA 分账器，金额保留两位，人数不能为零'
const receipt = new URL('./t1-retry.json', import.meta.url)
const limits = { total: 5, day: 5, observeTurnUsage: true, tokens: 5 * (65536 + maxOutput) }
const attempts: {
  start: string
  bytes: number
  paired: number
  elapsedMs?: number
  tool?: string
  responseHash?: string
  usage?: object
  failure?: string
}[] = []
let reserved = false

/** Preserve an exclusive disk marker before the first dispatch, including on interruption. */
function persist(status?: RunStatus) {
  const data =
    JSON.stringify(
      {
        goal,
        limits,
        attempts,
        ...(status
          ? {
              runHash: digest(status.runId),
              reason: status.reason,
              detail: status.detail,
              events: status.events,
              usage: status.usage,
              hash: status.delivery?.hash,
            }
          : {}),
      },
      null,
      2,
    ) + '\n'
  if (live) {
    writeFileSync(receipt, data, { flag: reserved ? 'w' : 'wx', mode: 0o600, flush: true })
    reserved = true
  }
  if (status)
    console.log(
      JSON.stringify({
        reason: status.reason,
        detail: status.detail,
        turns: status.turns,
        usage: status.usage,
        hash: status.delivery?.hash,
      }),
    )
}

/** Only this goal and its paired tool history may consume the explicit T1 grant. */
function scoped(client: Model): AgentConfig {
  const ids: string[] = []
  return {
    limits,
    context: { budget: 65536 },
    model: {
      model: client.model,
      async send(body, signal) {
        const req = JSON.parse(body)
        const input = req.input
        const user = JSON.parse(input[1].content)
        const history = input.slice(2).filter((item: { type: string }) => item.type !== 'reasoning')
        ensure(
          user.goal === goal &&
            !user.clarification &&
            !user.demo &&
            !user.base &&
            !user.supplements.length,
          'GOAL',
        )
        ensure(
          attempts.length < limits.total &&
            ids.length === attempts.length &&
            history.length === ids.length * 2 &&
            ids.every(
              (id, i) =>
                history[2 * i].type === 'function_call' &&
                history[2 * i].call_id === id &&
                history[2 * i + 1].type === 'function_call_output' &&
                history[2 * i + 1].call_id === id,
            ),
          'PAIRING',
        )
        const attempt: (typeof attempts)[number] = {
          start: new Date().toISOString(),
          bytes: Buffer.byteLength(body),
          paired: ids.length,
        }
        attempts.push(attempt)
        persist()
        const start = Date.now()
        let raw: string | undefined
        try {
          raw = await client.send(body, signal)
          const parsed = envelope(raw, client.model)
          attempt.responseHash = digest(parsed.id)
          attempt.usage = parsed.usage
          const { call } = decode(parsed.data)
          ids.push(call.call_id)
          attempt.tool = ['read_context', 'write_candidate', 'check_candidate', 'finish'].includes(
            call.name,
          )
            ? call.name
            : 'unrecognized'
          return raw
        } catch (error) {
          attempt.failure = error instanceof Fault ? error.code : 'UNKNOWN'
          // The runtime owns validation and billing, even for rejected tool proposals.
          if (raw !== undefined) return raw
          throw error
        } finally {
          attempt.elapsedMs = Date.now() - start
          persist()
          console.log(JSON.stringify(attempt))
        }
      },
    },
  }
}

async function config(): Promise<AgentConfig> {
  if (offline) return scoped((await replay()).model)
  if (!live)
    return {
      enabled: () => false,
      limits,
      model: {
        model: 'disabled',
        async send() {
          throw new Fault('DISABLED')
        },
      },
    }
  const {
    API_URL: endpoint,
    CD_API_KEY: key,
    MODEL: model,
  } = parseEnv(readFileSync(new URL('../../.env.local', import.meta.url), 'utf8'))
  ensure(endpoint && model && key, 'CONFIG')
  const calibration = JSON.parse(readFileSync(new URL('./ar1-a.json', import.meta.url), 'utf8'))
  ensure(digest(model) === calibration.modelHash, 'MODEL_CHANGE')
  const prior = JSON.parse(readFileSync(new URL('./t1-run.json', import.meta.url), 'utf8'))
  ensure(
    prior.goal === goal && prior.attempts.length === 1 && prior.detail === 'USAGE_LIMIT',
    'TRIAL_STATE',
  )
  return scoped(responsesModel({ endpoint, key, model }))
}

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
/** Submit once through the normal workbench and observe the browser's own terminal status. */
async function create(page: Page) {
  const editor = page.getByRole('textbox', { name: '应用需求' })
  await editor.fill(goal)
  const submit = button(page, '生成应用')
  await submit.waitFor()
  ensure((await page.locator('.lastWork').count()) === 0, 'NOT_EMPTY')
  const finished = page.waitForResponse(
    async (response) => {
      if (
        !/\/api\/runs\/[a-f0-9-]+$/.test(response.url()) ||
        response.request().method() !== 'GET' ||
        !response.ok()
      )
        return false
      return (await response.json()).phase === 'ended'
    },
    { timeout: 195000 },
  )
  await submit.click()
  const status: RunStatus = await (await finished).json()
  persist(status)
  ensure(status.turns === attempts.length && status.reason === 'delivery_requested', 'NOT_DELIVERED')
  await page.getByText('已保存到本机', { exact: true }).first().waitFor()
  await button(page, '代码').click()
  const code = await page.locator('pre').textContent()
  ensure(code && digest(code) === status.delivery?.hash, 'SOURCE_MISMATCH')
  await button(page, '预览').click()
  await page.reload()
  await page.getByText('已保存到本机', { exact: true }).first().waitFor()
  ensure(status.turns === attempts.length, 'UNEXPECTED_SEND')
}

/** Check the already adopted artifact without invoking a provider or altering its source. */
async function verify(page: Page) {
  const run = JSON.parse(readFileSync(receipt, 'utf8'))
  await button(page, '代码').click()
  const source = await page.locator('pre').textContent()
  ensure(source && digest(source) === run.hash, 'ARTIFACT_MISMATCH')
  await button(page, '预览').click()
  const app = page.frameLocator('iframe[title="应用预览"]')
  const amount = app.getByRole('textbox', { name: '账单总额（元）' })
  const people = app.getByRole('textbox', { name: '分账人数' })
  const calc = app.getByRole('button', { name: '计算分账' })
  await page.screenshot({ path: 'validation/m1/t1-start.png' })
  await amount.fill('120')
  for (const count of ['3', '4', '0']) {
    await people.fill(count)
    if (await calc.isEnabled()) await calc.click()
    const displayed = await app.locator('#app').innerText()
    console.log(JSON.stringify({ count, displayed: displayed.slice(-320) }))
    await page.screenshot({ path: 'validation/m1/t1-' + count + '.png' })
    if (count !== '0') ensure(displayed.includes(count === '3' ? '40.00' : '30.00'), 'WRONG_RESULT')
    else ensure(displayed.includes('不能为零') && !displayed.includes('¥ 30.00'), 'INVALID_ZERO')
  }
  const rect = await calc.boundingBox()
  ensure(rect && rect.width > rect.height, 'BUTTON_WRAPPED')
  await button(page, '停止预览').click()
  page.once('dialog', (d) => d.accept())
  await button(page, '重新运行').click()
  await button(page, '停止预览').waitFor()
  await amount.waitFor()
  ensure(attempts.length === 0, 'UNEXPECTED_SEND')
  console.log('Source matched, stop and reopen succeeded without model requests.')
}

/** Keep the generated project in an isolated browser profile. Review never loads model secrets. */
async function main() {
  ensure(['--offline', '--authorized-t1-retry', '--review', '--open'].includes(mode), 'MODE')
  const site = await start(offline ? 0 : 4403, undefined, await config())
  try {
    const context = await chromium.launchPersistentContext(offline ? '' : '.playwright/t1', {
      headless: mode !== '--open',
      viewport: mode === '--open' ? null : { width: 1440, height: 900 },
      args: browserArgs(site.pin),
      executablePath: process.env.CHROME_BIN,
    })
    try {
      const page = context.pages()[0] ?? (await context.newPage())
      page.setDefaultTimeout(9500)
      await page.goto(site.url)
      if (live || offline) await create(page)
      else await page.locator('.lastWork').click()
      const root = page.frameLocator('iframe[title="应用预览"]').locator('#app')
      await root.waitFor()
      await button(page, '停止预览').waitFor()
      if (mode === '--open') {
        console.log('T1 分账器已打开 · 本机复验 · 云端调用关闭')
        await context.waitForEvent('close', { timeout: 0 })
        return
      }
      console.log('Preview after reload:', (await root.ariaSnapshot()).slice(0, 1200))
      if (mode === '--review') await verify(page)
      if (live) await page.screenshot({ path: 'validation/m1/t1-start.png' })
    } finally {
      await context.close()
    }
  } finally {
    await site.close()
  }
}
main().catch((e: unknown) => {
  if (mode === '--open' && (e as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
    console.info('本机 4403 端口已占用。若 T1 已打开，请切回原分账器窗口。要生成新应用，请使用 npm run demo:cloud。')
    return
  }
  console.error(e instanceof Fault ? e.code : !live && e instanceof Error ? e.message : 'T1 启动失败，请检查端口、浏览器和本机存储。')
  process.exitCode = 1
})
