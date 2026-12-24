import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { cloudTrial } from '../../server/cloud.ts'
import { ensure, Fault, record, strictJSON } from '../../server/agent/guard.ts'
import { envelope } from '../../server/agent/model.ts'
import { candidate } from '../../server/execution/candidate.ts'

const collections = process.argv[4] === '--collections'
const prefix = collections ? '.env.b33-' : '.env.b3-'
const origin = collections
  ? 'https://atom-b33-studio.onrender.com'
  : 'https://atom-b32-studio.onrender.com'
const operator = readFileSync(prefix + 'operator', 'utf8').trim()
const [run, goal] = process.argv.slice(2)
const provider = cloudTrial().model

/** Exclusive numbered reservations survive process interruption. No automatic retries. */
function reserve(id: string) {
  for (let n = 1; n <= 16; n++) {
    try {
      writeFileSync(prefix + 'call-' + n, JSON.stringify({ run, id, at: new Date() }), {
        flag: 'wx',
        mode: 0o600,
      })
      return n
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  throw new Fault('LIMIT')
}

/** Only the one pinned studio receives the operator credential. */
async function exchange(reply?: { id: string; answer: string }) {
  const res = await fetch(origin + '/api/operator', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', authorization: 'Bearer ' + operator },
    redirect: 'error',
    body: JSON.stringify({ run, ...reply }),
    signal: AbortSignal.timeout(60000),
  })
  ensure(res.ok, 'HTTP_' + res.status)
  const data = strictJSON(await res.text())
  ensure(record(data), 'PROTOCOL')
  return data
}

/** Explicitly approve a complete, rehashed candidate. Escape terminal control characters. */
async function review(raw: unknown) {
  ensure(record(raw), 'SOURCE')
  const source = candidate(raw.files)
  ensure(source.inputHash === raw.inputHash, 'HASH')
  for (const file of source.files) {
    ensure(!/[\p{Cf}\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(file.source), 'CONTROL')
    console.log('\n---', file.path, '---\n' + file.source)
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(
      '审阅全部源码后输入摘要，其他输入拒绝构建 ' + source.inputHash + '\n',
    )
    return answer.trim() === source.inputHash ? source.inputHash : 'reject'
  } finally {
    rl.close()
  }
}

/** Keep the claimed job in memory across transport failures. Every explicit retry consumes a reservation. */
async function requestModel(id: string, body: string) {
  for (;;) {
    console.log('模型请求', reserve(id), '/ 16')
    try {
      return await provider.send(body, AbortSignal.timeout(180000))
    } catch (error) {
      if (!collections || !(error instanceof Fault) || error.code !== 'UPSTREAM_UNKNOWN')
        throw error
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try {
        const answer = await rl.question(
          '模型连接中断，本次可能计费。确认工作台任务仍有效后输入 retry 重试当前步骤，其他输入停止。\n',
        )
        if (answer.trim() !== 'retry') throw error
      } finally {
        rl.close()
      }
    }
  }
}

/** Serve exactly one manually selected run. The key is used only by the configured provider transport. */
async function main() {
  ensure(run && /^[a-f0-9-]{36}$/.test(run) && goal && process.stdin.isTTY, 'USAGE')
  let idle = Date.now()
  while (Date.now() - idle < 240000) {
    const job = await exchange()
    if (job.waiting) {
      await sleep(1400)
      continue
    }
    const { id } = job
    ensure(typeof id === 'string', 'PROTOCOL')
    if (job.kind === 'review') {
      const answer = await review(job.source)
      await exchange({ id, answer })
      ensure(answer !== 'reject', 'REJECTED')
      console.log('已提交审核结果，等待云端构建和接口校验')
    } else {
      ensure(job.kind === 'model' && typeof job.body === 'string', 'PROTOCOL')
      const body = JSON.parse(job.body)
      ensure(
        body.model === 'review-bridge' &&
          JSON.parse(body.input[1].content).goal === goal &&
          body.store === false &&
          body.stream === false &&
          body.tools.every((t: { type: string }) => t.type === 'function'),
        'SCOPE',
      )
      const last = body.input.at(-1)
      if (last.type === 'function_call_output') {
        const result = JSON.parse(last.output)
        if (result.checked) console.log('检查结果', result.ok, result.diagnostic ?? '')
      }
      body.model = provider.model
      const raw = await requestModel(id, JSON.stringify(body))
      const { data, usage } = envelope(raw, provider.model)
      ensure(Array.isArray(data.output), 'OUTPUT')
      const calls = data.output.filter(record).filter((item) => item.type === 'function_call')
      console.log(
        '已返回',
        usage,
        calls.map((c) =>
          String(c.name)
            .replace(/[^a-z_]/g, '')
            .slice(0, 30),
        ),
      )
      const output = data.output.filter(
        (item) =>
          !record(item) ||
          item.type !== 'reasoning' ||
          item.error ||
          item.refusal ||
          'call_id' in item ||
          'arguments' in item ||
          'tool_call' in item,
      )
      const answer = JSON.stringify({
        id: data.id,
        status: data.status,
        model: 'review-bridge',
        usage: data.usage,
        error: data.error,
        refusal: data.refusal,
        incomplete_details: data.incomplete_details,
        output,
      })
      await exchange({ id, answer })
      if (calls.length === 1 && calls[0]?.name === 'finish') return
    }
    idle = Date.now()
  }
  throw new Fault('WAIT_TIMEOUT')
}
main().catch((e) => {
  console.error(e instanceof Fault ? e.code : 'TRANSPORT_OR_INPUT')
  process.exitCode = 1
})
