import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { Gateway, newToken, cookieName } from './store.ts'
import { Problem } from './domain.ts'
import { outageTest } from './check.ts'

const boot = randomUUID()
const assets = new Map<string, { type: string; data: Buffer }>()
const attempts = new Map<string, number>()
let started = Date.now(),
  total = 0
/** Rate-limit anonymous API use and cap the number of new sessions per minute. */
function limit(req: IncomingMessage): void {
  if (Date.now() - started > 60000) {
    attempts.clear()
    started = Date.now()
    total = 0
  }
  const key =
    String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress)
      .split(',')
      .at(-1)
      ?.trim() ?? 'unknown'
  const n = (attempts.get(key) ?? 0) + 1
  if (n > 140 || ++total > 900) throw new Problem(429, 'BUSY')
  attempts.set(key, n)
}
/** Decode a small JSON object with no cross-origin access. */
async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > 4096) throw new Problem(413, 'INVALID')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString())
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('object expected')
    return value as {
      preview?: string
      mode?: import('./domain.ts').Mode
      project?: string
      write?: unknown
    }
  } catch {
    throw new Problem(400, 'INVALID')
  }
}
/** Serve the fixed assets and validated gateway calls. Never return raw database errors. */
async function handle(
  api: Gateway,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = req.url ?? ''
  const send = (status: number, value: unknown) => {
    res
      .writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      .end(JSON.stringify(value))
  }
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  const frame = path === '/frame'
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; " +
      (frame
        ? "frame-ancestors 'self'; sandbox allow-scripts"
        : "frame-src 'self'; frame-ancestors 'none'; connect-src 'self'"),
  )
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/healthz')
        return send(200, { sample: 'todos-v1', boot, poolCheck: 'passed' })
      const asset = assets.get(path)
      if (!asset) throw new Problem(404, 'NOT_FOUND')
      res
        .writeHead(200, { 'content-type': asset.type + '; charset=utf-8' })
        .end(asset.data)
      return
    }
    if (req.method !== 'POST') throw new Problem(405, 'METHOD')
    if (
      req.headers.origin !== 'https://' + req.headers.host ||
      req.headers['content-type'] !== 'application/json'
    )
      throw new Problem(403, 'DENIED')
    limit(req)
    const v = await body(req)
    const existing = req.headers.cookie?.match(
      /(?:^|; *)__Host-a0p=([0-9a-f]{64})(?:;|$)/,
    )?.[1]
    if (path === '/api/open') {
      const token = existing ?? newToken()
      const p = await api.open(token, !existing, v.mode ?? 'current', v.project)
      if (!existing)
        res.setHeader(
          'Set-Cookie',
          cookieName +
            '=' +
            token +
            '; Secure; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000',
        )
      return send(200, p)
    }
    if (!existing || !v.preview) throw new Problem(403, 'DENIED')
    if (path === '/api/close') {
      api.close(existing, v.preview)
      return send(200, { closed: true })
    }
    if (path === '/api/write' && v.project)
      return send(200, await api.write(existing, v.preview, v.project, v.write))
    throw new Problem(404, 'NOT_FOUND')
  } catch (e) {
    if (e instanceof Problem) return send(e.status, { error: e.message })
    console.error('Storage request unavailable', safeCode(e))
    send(503, { error: 'UNAVAILABLE' })
  }
}
function safeCode(e: unknown): string {
  const code = e && typeof e === 'object' && 'code' in e ? String(e.code) : ''
  return /^[A-Z0-9]{5,18}$/.test(code) ? code : 'UNKNOWN'
}
/** Run schema setup and isolated checks before binding the public port. */
async function start(): Promise<void> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Problem(503, 'NO_DATABASE')
  const db = new Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 5000,
    statement_timeout: 4500,
  })
  db.on('error', (e) => console.error('Pool interrupted', safeCode(e)))
  await db.query(await readFile('schema.sql', 'utf8'))
  console.info('Schema ready')
  await outageTest(connectionString, db)
  const files = [
    ['/', 'index.html', 'text/html'],
    ['/frame', 'frame.html', 'text/html'],
    ['/host.js', 'dist/host.js', 'text/javascript'],
    ['/client.js', 'dist/client.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
  ] as const
  for (const [url, file, type] of files)
    assets.set(url, { type, data: await readFile(file) })
  const api = new Gateway(db)
  const server = createServer(
    { requestTimeout: 10000, maxHeaderSize: 8192 },
    (req, res) => void handle(api, req, res),
  )
  server.listen(Number(process.env.PORT || 10000), '0.0.0.0')
  process.once('SIGTERM', () => {
    server.close(() => void db.end())
  })
}
start().catch((e) => {
  console.error(
    'Boot check failed',
    safeCode(e),
    e instanceof Problem ? e.message : '',
  )
  process.exit(1)
})
