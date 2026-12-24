import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { Pool } from 'pg'
import { access, boot, migrate, type Command } from './store.ts'
import { decode, digest, Problem, requireThat, release } from './protocol.ts'
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/host.js', ['host.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
] as const)
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 3,
  connectionTimeoutMillis: 5000,
  statement_timeout: 4500,
  idle_in_transaction_session_timeout: 10000,
})
db.on('error', () => console.error('Pool interrupted'))
let reset = 0,
  count = 0
/** Only same-origin JSON requests are accepted. Never expose connection details or code errors. */
async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? ''
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  const nonce = randomBytes(18).toString('base64')
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'`,
  )
  function send(status: number, data: unknown) {
    const body = JSON.stringify(data)
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (body.length > 4096 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      res.setHeader('Content-Encoding', 'gzip')
      res.writeHead(status).end(gzipSync(body))
    } else res.writeHead(status).end(body)
  }
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (url === '/healthz')
        return send(200, { boot, release, commit: process.env.RENDER_GIT_COMMIT?.slice(0, 40) })
      const file = assets.get(url as '/' | '/host.js' | '/style.css')
      requireThat(file, 404, 'NOT_FOUND')
      const content = readFileSync(file[0], 'utf8')
      res
        .writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8' })
        .end(url === '/' ? content.replace('NONCE', nonce) : content)
      return
    }
    requireThat(req.method === 'POST' && (url === '/open' || url === '/call'), 405, 'METHOD')
    requireThat(
      req.headers.origin === 'https://' + req.headers.host &&
        req.headers['content-type'] === 'application/json',
      403,
      'DENIED',
    )
    if (Date.now() > reset) {
      count = 0
      reset = Date.now() + 60000
    }
    requireThat(++count <= 180, 429, 'BUSY')
    const chunks: Buffer[] = []
    let n = 0
    for await (const part of req) {
      requireThat((n += part.length) <= 2048, 413, 'SIZE')
      chunks.push(part)
    }
    let v: Command
    try {
      v = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      throw new Problem(400, 'INVALID')
    }
    requireThat(v && typeof v === 'object' && !Array.isArray(v))
    const token = req.headers.cookie?.match(/(?:^|; *)__Host-a3=([0-9a-f]{64})(?:;|$)/)?.[1]
    requireThat(token || url === '/open', 403, 'DENIED')
    const id = token ?? randomBytes(32).toString('hex')
    if (url === '/call') v.action = decode(v.action)
    else requireThat(Object.keys(v).length === 0)
    const response = await access(db, digest(id), !token, url === '/call' ? v : undefined)
    if (!token)
      res.setHeader(
        'Set-Cookie',
        '__Host-a3=' + id + '; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=2592000',
      )
    send(200, response)
  } catch (e) {
    if (e instanceof Problem) return send(e.status, { error: e.message })
    console.error('Request failed', safeCode(e))
    send(503, { error: 'UNAVAILABLE' })
  }
}
function safeCode(e: unknown) {
  const code = e && typeof e === 'object' && 'code' in e ? String(e.code) : ''
  return /^[A-Z0-9_]{4,20}$/.test(code) ? code : 'UNKNOWN'
}
async function start() {
  requireThat(process.env.DATABASE_URL, 503, 'MISSING_CONFIG')
  await migrate(db)
  const server = createServer(
    { requestTimeout: 12000, maxHeaderSize: 8192 },
    (req, res) => void handle(req, res),
  )
  server.listen(Number(process.env.PORT || 10000), '0.0.0.0')
  process.once('SIGTERM', () => server.close(() => void db.end()))
}
start().catch((e) => {
  console.error('Startup failed', e instanceof Problem ? e.message : safeCode(e))
  process.exit(1)
})
