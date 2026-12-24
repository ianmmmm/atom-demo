import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { review } from './review-source.ts'
import { ensure, Fault, record, strictJSON } from '../../server/agent/guard.ts'
import { uuid } from '../../projects/submission.ts'

/** Review exactly one queued source revision. No model credentials or local code execution. */
async function main() {
  const run = process.argv[2]
  uuid(run)
  ensure(process.stdin.isTTY, 'TTY_REQUIRED')
  const { STUDIO_ORIGIN: origin, OPERATOR_TOKEN: token } = parseEnv(
    readFileSync('.env.b35-operator', 'utf8'),
  )
  ensure(
    origin &&
      /^https:\/\/[a-z0-9-]+\.onrender\.com$/.test(origin) &&
      token &&
      /^[a-zA-Z0-9_-]{32,128}$/.test(token),
    'CONFIG',
  )
  const headers = { origin, 'content-type': 'application/json', authorization: 'Bearer ' + token }
  async function exchange(body: object) {
    const response = await fetch(origin + '/api/operator', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    })
    ensure(response.ok, 'HTTP_' + response.status)
    const data = strictJSON(await response.text())
    ensure(record(data), 'PROTOCOL')
    return data
  }
  const { run: id, turn, source } = await exchange({ run })
  ensure(run === id && typeof turn === 'number' && record(source), 'PROTOCOL')
  console.log('任务', id, '第', turn, '轮')
  const answer = await review(source)
  const approved = answer !== 'reject'
  const result = await exchange({ run, turn, hash: source.inputHash, approved })
  ensure(result.accepted === true, 'PROTOCOL')
  console.log(approved ? '已批准本次源码，工作台将继续构建。' : '已拒绝本次构建。')
}
main().catch((error) => {
  console.error(
    '审核未确认，请在工作台核对任务状态。',
    error instanceof Fault ? error.code : 'CONFIG_OR_CONNECTION',
  )
  process.exitCode = 1
})
