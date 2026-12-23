import { readFileSync, writeFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { Budget } from '../../server/agent/budget.ts'
import { inputBudget, maxOutput } from '../../server/agent/context.ts'
import { digest, ensure, Fault, record, strictJSON } from '../../server/agent/guard.ts'
import { decode, responsesModel } from '../../server/agent/model.ts'
import { parseToolCall } from '../../server/agent/tools.ts'
import { calibration } from './calibration.ts'

const receipt = new URL('./ar1-a.json', import.meta.url)
const serialize = (data: object) => JSON.stringify(data, null, 2) + '\n'

/** Read protocol evidence even when the budget gate stops processing. Never execute a handler. */
function inspect(raw: string, model: string) {
  const data = strictJSON(raw)
  ensure(record(data), 'PROTOCOL')
  const status = ['completed', 'incomplete', 'failed', 'cancelled'].find((s) => s === data.status)
  const info = {
    status: status ?? 'other',
    modelMatches: data.model === model,
    refused:
      Boolean(data.refusal) ||
      (Array.isArray(data.output) &&
        data.output.some(
          (item) =>
            record(item) &&
            Array.isArray(item.content) &&
            item.content.some((c) => record(c) && c.type === 'refusal'),
        )),
    costFieldPresent: [data, data.usage].some(
      (x) => record(x) && ['cost', 'total_cost', 'cost_usd'].some((k) => Object.hasOwn(x, k)),
    ),
  }
  try {
    const { call } = decode(data)
    parseToolCall(call, false)
    return {
      ...info,
      validatedTool: call.name,
      callHash: digest(call.call_id),
      argumentsHash: digest(call.arguments),
    }
  } catch (e) {
    return { ...info, protocolError: e instanceof Fault ? e.code : 'UNKNOWN' }
  }
}

/** Local preflight by default. A live run requires a separate grant and an unused receipt path. */
async function main(): Promise<void> {
  const live = process.argv.length === 3 && process.argv[2] === '--authorized-ar1-a'
  ensure(live || process.argv.length === 2, 'ARGUMENTS')
  const env = parseEnv(readFileSync(new URL('../../.env.local', import.meta.url), 'utf8'))
  const { API_URL: endpoint, CD_API_KEY: key, MODEL: model } = env
  ensure(endpoint && key && model && !model.includes(key), 'CONFIG')
  const limits = { total: 1, day: 1, tokens: inputBudget + maxOutput }
  const budget = new Budget(limits)
  let sent = false
  let httpStatus: number | undefined
  let requestIdHash: string | undefined
  let costHeaderPresent = false
  let observation: ReturnType<typeof inspect> | undefined
  const client = responsesModel({ endpoint, key, model }, async (url, init) => {
    ensure(live && !sent && init?.method === 'POST' && init.redirect === 'error', 'TRANSPORT')
    sent = true
    const response = await fetch(url, init)
    httpStatus = response.status
    const id = response.headers.get('x-request-id')
    if (id) requestIdHash = digest(id)
    costHeaderPresent = [...response.headers.keys()].some((k) => /(^|-)cost($|-)/.test(k))
    return response
  })
  const start = Date.now()
  const evidence = {
    startedUTC: new Date(start).toISOString(),
    modelHash: digest(model),
    inputBudget,
    maxOutput,
    requestHash: '',
    requestBytes: 0,
  }
  const run = calibration(
    {
      model,
      async send(body, signal) {
        ensure(!body.includes(key), 'CREDENTIAL')
        evidence.requestBytes = Buffer.byteLength(body)
        evidence.requestHash = digest(body)
        if (!live) throw new Fault('PREFLIGHT_ONLY')
        // Reserve the attempt before network I/O. A crash leaves a non-reusable marker.
        writeFileSync(receipt, serialize({ ...evidence, state: 'reserved' }), {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        })
        const raw = await client.send(body, signal)
        observation = inspect(raw, model)
        return raw
      },
    },
    budget,
  )
  const report = await run()
  if (!live) {
    ensure(!sent && report.failure === 'PREFLIGHT_ONLY', 'PREFLIGHT_FAILED')
    console.log(serialize({ ...evidence, attempts: 0 }))
    return
  }
  ensure(sent, 'NOT_SENT_CHECK_RESERVATION')
  const result = {
    ...evidence,
    elapsedMs: Date.now() - start,
    attempts: 1,
    httpStatus,
    requestIdHash,
    costHeaderPresent,
    observation,
    report,
    budgetPaused: budget.paused,
    toolExecutions: 0,
    followups: 0,
  }
  writeFileSync(receipt, serialize(result), { flush: true })
  console.log(serialize(result))
}

main().catch((error: unknown) => {
  console.error(error instanceof Fault ? error.code : 'CHECK_RECEIPT_DO_NOT_RETRY')
  process.exitCode = 1
})
