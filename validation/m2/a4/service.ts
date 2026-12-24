import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { manifest, release } from '../a3/protocol.ts'
import { suite, type Evidence } from './suite.ts'
const checks: Evidence[] = []
const state = {
  boot: randomUUID(),
  commit: process.env.RENDER_GIT_COMMIT?.match(/^[a-f0-9]{40}$/)?.[0],
  node: process.version,
  release,
  phase: 'running',
  checks,
  arbitraryCodeEnabled: false,
}
const labels: Record<string, string> = {
  access: '只读授权与撤销',
  history: '历史预览副本',
  trial: '候选试用副本',
  integrity: '前后端与源码校验',
  conflict: '并发写入冲突',
  late: '换版与迟到任务',
}
function page() {
  const rows = Object.entries(labels)
    .map(([id, title]) => {
      const row = checks.find((x) => x.name === id)
      const verdict = row?.passed
        ? '通过'
        : !row
          ? '等待'
          : state.phase === 'failed'
            ? '未通过'
            : '执行中'
      return (
        '<li><b>' +
        title +
        '</b><span>' +
        (row?.ms ? row.ms + ' ms' : '') +
        '</span><strong>' +
        verdict +
        '</strong></li>'
      )
    })
    .join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
 ${state.phase === 'running' ? '<meta http-equiv="refresh" content="3">' : ''}
 <title>Atom · 全栈应用接入评审</title><style>
 body{font:15px/1.6 system-ui;background:#f3f6f4;color:#173b32;margin:0 auto;padding:6vh 18px;max-width:740px}
 header,li{display:flex;align-items:center;gap:14px}header{justify-content:space-between}header b{font-size:21px}
 a,strong{color:#17604d}h1{font-size:clamp(23px,5vw,34px);margin-bottom:0}p,span{color:#567067}
 ul{list-style:none;padding:0 18px;border-radius:18px;background:white;border:1px solid #dfebe4}
 li{padding:17px 0;border-bottom:1px solid #edf1ee}li:last-child{border:0}span{margin-left:auto;font-size:13px}small{color:#6a4a1e}
 </style><header><b>✳ Atom</b><a href="/report">查看原始记录 ↗</a></header>
 <h1>全栈应用接入评审</h1><p>A4 · 固定样本 · ${checks.filter((x) => x.passed).length} / 6 通过 · ${state.phase === 'complete' ? '已完成' : state.phase === 'failed' ? '验证中断' : '正在验证'}</p>
 <ul>${rows}</ul><small>当前仅允许可信样本。任意代码执行尚未开放。</small>
 <p>使用独立测试身份与合成数据。历史和试用模式复用同一份待办产物。报告按服务启动批次更新。</p></html>`
}
/** Fixed tests run once per boot. No input, job dispatch, credentials or record values in the public report. */
async function main() {
  if (!process.env.DATABASE_URL || process.version !== manifest.node) throw Error('CONFIG')
  const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 6000,
    idle_in_transaction_session_timeout: 9000,
  })
  db.on('error', () => console.error('Database connection interrupted'))
  try {
    await db.query(readFileSync('schema.sql', 'utf8'))
    const result = await suite(db, readFileSync('release.json'), checks)
    Object.assign(state, result)
  } finally {
    await db.end()
  }
  if (checks.length !== 6 || checks.some((x) => !x.passed)) throw Error('INCOMPLETE')
  state.phase = 'complete'
  console.info('A4 complete', checks.length)
}
createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  )
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
  if (req.url === '/')
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page())
  if (req.url === '/report' || req.url === '/healthz')
    return res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(req.url === '/report' ? state : { phase: state.phase }))
  return res.writeHead(404).end()
}).listen(Number(process.env.PORT || 10000), '0.0.0.0', () => {
  void main().catch((e: unknown) => {
    state.phase = 'failed'
    const code = e && typeof e === 'object' && 'code' in e ? String(e.code) : ''
    console.error(
      'A4 halted',
      checks.at(-1)?.name ?? 'setup',
      /^[A-Z0-9_]{4,24}$/.test(code)
        ? code
        : e instanceof Error && /^[A-Z_]{3,25}$/.test(e.message)
          ? e.message
          : 'UNKNOWN',
    )
  })
})
