import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import { digest, ensure, fields, strictJSON, Fault } from '../../../server/agent/guard.ts'
import { unpack } from '../../../server/execution/direct/artifact.ts'
import { invoke, type Row } from '../../../server/execution/direct/execute.ts'
import { catalog, type Sample, parseAction, verify, isSample } from './policy.ts'

const read = (name: string) => readFileSync(name, 'utf8')
const manifest = JSON.parse(read('releases/manifest.json'))
const bundles = new Map(
  (Object.keys(catalog) as Sample[]).map((key) => [
    key,
    unpack(strictJSON(read('releases/' + key + '.json')), {
      inputHash: catalog[key],
      release: manifest[key],
    }),
  ]),
)
const frameStyle = read('frame.css')
const html = read('index.html'),
  js = read('host.js'),
  css = read('style.css')
const host = process.env.RENDER_EXTERNAL_HOSTNAME
ensure(host && /^[a-z0-9.-]+$/.test(host), 'CONFIG')
const boot = randomUUID()
type Collection = { revision: number; rows: Row[] }
type Session = { last: number; todo: Collection; book: Collection }
const sessions = new Map<string, Session>()
let reset = 0,
  total = 0,
  busy = false
const lifetime = 30 * 60_000
const key = (v: string) => digest('demo:' + v)
function seed(titles: string[], flag: string) {
  return {
    revision: 0,
    rows: titles.map((title, index) => ({
      id: randomUUID(),
      title,
      [flag]: index === titles.length - 1,
    })),
  }
}
function open(req: IncomingMessage, res: ServerResponse) {
  const now = Date.now()
  for (const [id, s] of sessions) if (s.last + lifetime < now) sessions.delete(id)
  const cookie = req.headers.cookie?.match(/(?:^|; *)__Host-b2c=([0-9a-f]{64})(?:;|$)/)?.[1]
  const found = cookie && sessions.get(key(cookie))
  if (found) {
    found.last = now
    return found
  }
  ensure(req.url === '/open', 'SESSION', 401)
  ensure(sessions.size < 300, 'CAPACITY', 429)
  const token = randomBytes(32).toString('hex')
  const session = {
    last: now,
    todo: seed(['整理本周的阅读笔记', '选一张周末展览的票', '给窗台的植物浇水'], 'done'),
    book: seed(['看不见的城市', '宇宙的琴弦', '悉达多'], 'read'),
  }
  sessions.set(key(token), session)
  res.setHeader('Set-Cookie', '__Host-b2c=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict')
  return session
}

/** Explicit routes for fixed previews. Source, filesystem paths and runtime options never come from HTTP. */
async function handle(req: IncomingMessage, res: ServerResponse) {
  const nonce = randomBytes(18).toString('base64')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader(
    'content-security-policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'`,
  )
  function json(status: number, data: unknown) {
    const body = JSON.stringify(data)
    res.setHeader('content-type', 'application/json; charset=utf-8')
    if (body.length > 4096 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      res.setHeader('content-encoding', 'gzip')
      res.writeHead(status).end(gzipSync(body))
    } else res.writeHead(status).end(body)
  }
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.url === '/healthz')
        return json(200, {
          boot,
          commit: process.env.RENDER_GIT_COMMIT,
          mode: 'reviewed-only',
          manifest,
        })
      if (req.url === '/')
        return res
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(html.replaceAll('NONCE', nonce))
      if (req.url === '/host.js')
        return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(js)
      if (req.url === '/style.css')
        return res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }).end(css)
      throw new Fault('NOT_FOUND', 404)
    }
    ensure(req.method === 'POST' && (req.url === '/open' || req.url === '/call'), 'METHOD', 405)
    ensure(
      req.headers.host === host &&
        req.headers.origin === 'https://' + host &&
        req.headers['content-type'] === 'application/json',
      'ORIGIN',
      403,
    )
    if (Date.now() >= reset) {
      reset = Date.now() + 60000
      total = 0
    }
    ensure(++total <= 180, 'RATE', 429)
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const part of req) {
      ensure((bytes += part.length) <= 2048, 'SIZE', 413)
      chunks.push(part)
    }
    const input = strictJSON(Buffer.concat(chunks).toString())
    fields(input, req.url === '/open' ? ['sample'] : ['sample', 'release', 'revision', 'action'])
    const { sample } = input
    ensure(isSample(sample))
    const bundle = bundles.get(sample)!
    const session = open(req, res)
    const data = sample.startsWith('todo') ? session.todo : session.book
    const { release, js: client, css: style } = bundle
    if (req.url === '/open')
      return json(200, {
        sample,
        release,
        revision: data.revision,
        client: Buffer.from(client).toString('base64'),
        style: style + '\n' + frameStyle,
        boot,
      })
    const action = parseAction(sample, input.action)
    ensure(input.release === release && input.revision === data.revision, 'CONFLICT', 409)
    ensure(action.type !== 'add' || data.rows.length < 50, 'FULL', 429)
    ensure(!busy, 'BUSY', 429)
    busy = true
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const started = Date.now()
      const result = await invoke(
        bundle,
        { inputHash: catalog[sample], release: manifest[sample] },
        action,
        data.rows,
        controller.signal,
      )
      ensure(
        !controller.signal.aborted && !res.destroyed && input.revision === data.revision,
        'CANCELLED',
        409,
      )
      const next = verify(sample, data.rows, action, result)
      if (action.type !== 'list') {
        data.rows = next
        data.revision++
      }
      json(200, {
        release,
        sample,
        revision: data.revision,
        rows: next,
        elapsed: Date.now() - started,
      })
    } finally {
      busy = false
    }
  } catch (err) {
    const problem = err instanceof Fault ? err : new Fault('UNAVAILABLE', 503)
    if (!res.destroyed && !res.headersSent) json(problem.http, { error: problem.code })
  }
}

const app = createServer(
  { requestTimeout: 10000, maxHeaderSize: 8192 },
  (req, res) => void handle(req, res),
)
app.listen(Number(process.env.PORT ?? 10000), '0.0.0.0')
process.once('SIGTERM', () => app.close())
