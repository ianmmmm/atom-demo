import Fastify, { type FastifyRequest } from 'fastify'
import { AgentService, type AgentConfig } from './agent/service.ts'
import { Fault, ensure, fields, strictJSON } from './agent/guard.ts'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { archives } from './archives.ts'
import type { Sample } from '../shared/contracts.ts'

const asset = (path: string) => readFile(new URL('../dist/' + path, import.meta.url), 'utf8')
const block = "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; "
const common = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'permissions-policy':
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(), fullscreen=()',
}

/** Render a fixed shell, binding CSP to the trusted bootstrap and an optional final-script digest. */
function shell(
  desk: string,
  bridge: string,
  digest: string | undefined,
  theme: 'app-v1' | 'archive-v1',
  hosted = false,
) {
  const hash = createHash('sha256').update(bridge).digest('base64')
  const app = digest ? " 'sha256-" + Buffer.from(digest, 'hex').toString('base64') + "'" : ''
  const policy =
    (hosted ? 'sandbox allow-scripts allow-forms; ' : '') +
    block +
    'frame-ancestors ' +
    desk +
    "; connect-src 'none'; frame-src 'none'; worker-src 'none'; " +
    "style-src 'unsafe-inline'; script-src 'sha256-" +
    hash +
    "'" +
    app +
    "; script-src-attr 'none'"
  const body =
    '<!doctype html><html lang="zh-CN" data-desk="' +
    desk +
    '" data-hosted="' +
    hosted +
    '"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style data-theme="' +
    theme +
    '">' +
    (theme === 'app-v1' ? ':where(body){margin:0}' : archiveStyles) +
    '</style><body><main id="app"></main><script>' +
    bridge +
    '</script></body></html>'
  return { policy, body }
}

const archiveStyles = [
  ':where(*){box-sizing:border-box}',
  ':where(body){margin:0;min-height:100vh;display:grid;place-items:center;padding:clamp(12px,5vw,52px);background:#eef4f1;color:#172f29;font:16px/1.65 system-ui,sans-serif}',
  ':where(#app){background:white;border:1px solid #d5e3dc;box-shadow:0 10px 35px #173b2d0d;width:min(100%,420px);min-width:0;border-radius:20px;padding:clamp(18px,5vw,36px)}',
  ':where(input,button){font:inherit;color:inherit;padding:11px 14px;border-radius:10px;border:1px solid #bccfc7;min-width:0}',
  ':where(input:not([type=checkbox]),button){width:100%;margin-bottom:12px}',
  ':where(button){border:none;background:#205c48;color:white;cursor:pointer}',
  ':where(ul){list-style:none;margin:0;padding:0}',
  ':where(li){display:flex;align-items:center;gap:12px;overflow-wrap:anywhere;border-top:1px solid #ebeeed;padding:10px 0}',
  ':where(li span){flex:1}:where(li button){width:auto;margin:0;padding:5px 9px;background:#fff0ed;color:#893625}',
  ':where(input[type=checkbox]){accent-color:#205c48;width:20px;height:20px}',
  ':where(#app>div:not(:empty)){font-weight:600;font-size:28px;text-align:center}',
].join('')

/** Serve explicit host/path pairs only. The gateway never loads model configuration or runs samples. */
export async function createGateway(
  port: number,
  tls?: { cert: Buffer; key: Buffer },
  fixtures?: Sample[],
  agent?: AgentConfig,
  hosted = false,
  hostname?: string,
) {
  // Never use a forwarded header to decide which public host is trusted.
  if (hostname !== undefined)
    ensure(
      hosted && hostname.length <= 253 && /^(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(hostname),
      'CONFIG',
    )
  const app = Fastify({
    logger: false,
    ...(tls ? { https: tls } : {}),
    bodyLimit: 1024,
    requestTimeout: 10000,
  })
  const examples = fixtures ?? (await archives())
  const mode = hosted ? 'cloud' : (agent?.mode ?? (agent ? 'cloud' : 'archive'))
  const index = (await asset('index.html')).replace(
    '<html ',
    `<html data-mode="${mode}" data-interactive="${hosted || agent?.interactive === true}" data-hosted="${hosted}" `,
  )
  const bridge = (await asset('preview/bridge.js')).replace(/\r\n?/g, '\n')
  if (/<\/script/i.test(bridge)) throw new Error('Unsafe bootstrap')
  const files = new Map<string, string>([['/', index]])
  // Serve only files from the current build, including the on-demand code reader.
  const manifest: Record<string, { file: string; css?: string[] }> = JSON.parse(
    await asset('.vite/manifest.json'),
  )
  const assets = new Set(
    Object.values(manifest).flatMap((entry) => [entry.file, ...(entry.css ?? [])]),
  )
  for (const path of assets)
    if (/^assets\/[\w-]+\.(?:js|css)$/.test(path)) files.set('/' + path, await asset(path))
  const sessions = new Map<string, { expiry: number; csrf: string }>()
  const valid = (owner: string) => (sessions.get(owner)?.expiry ?? 0) > Date.now()
  const runtime = agent ? new AgentService(agent, valid) : undefined
  app.addHook('onClose', async () => runtime?.close())
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, buf, done) => {
    try {
      done(
        null,
        strictJSON(
          typeof buf === 'string' ? buf : new TextDecoder('utf-8', { fatal: true }).decode(buf),
        ),
      )
    } catch {
      done(new Error('Invalid JSON'))
    }
  })
  const deskPort = () => {
    const addr = app.server.address()
    return addr && typeof addr !== 'string' ? addr.port : port
  }
  const host = () => 'desk.localhost:' + deskPort()
  const origin = (req: FastifyRequest) => 'https://' + (hosted ? req.headers.host : host())
  app.setErrorHandler((error, _req, res) =>
    error instanceof Fault
      ? res.code(error.http).send({ error: error.code })
      : res.code(400).send({ error: 'invalid_request' }),
  )
  app.setNotFoundHandler((_req, res) => res.code(404).send({ error: 'not_found' }))
  app.addHook('onRequest', async (req, res) => {
    res.headers(common)
    const target = req.headers.host ?? ''
    if (hosted && req.method === 'GET' && req.url === '/healthz') return res.send({ ok: true })
    if (req.url.includes('?')) return res.code(404).send()
    const desk =
      hostname !== undefined
        ? target === hostname
        : target === host() || (hosted && /^(?:[a-z0-9-]+\.)+code\.run$/.test(target))
    const preview = hosted
      ? desk && /^\/shell\/[a-f0-9]{64}$/.test(req.url)
      : /^[a-f0-9]{32}\.preview\.localhost:\d+$/.test(target) &&
        target.endsWith(':' + deskPort()) &&
        /^\/(observe|shell\/[a-f0-9]{64})$/.test(req.url)
    if (req.method === 'GET' && preview) {
      const { policy, body } = shell(
        origin(req),
        bridge,
        req.url.split('/')[2],
        mode === 'cloud' ? 'app-v1' : 'archive-v1',
        hosted,
      )
      return res
        .type('text/html; charset=utf-8')
        .header('content-security-policy', policy)
        .send(body)
    }
    if (!desk) return res.code(404).send()
  })
  function token(req: FastifyRequest) {
    return /(?:^|;\s*)__Host-atom=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
  }
  function access(req: FastifyRequest) {
    const owner = token(req)
    ensure(owner && valid(owner), 'SESSION', 401)
    if (req.method === 'POST')
      ensure(
        req.headers.origin === origin(req) &&
          req.headers['content-type'] === 'application/json' &&
          req.headers['x-atom-csrf'] === sessions.get(owner)!.csrf,
        'CSRF',
        403,
      )
    ensure(runtime, 'UNAVAILABLE', 503)
    return { owner, service: runtime }
  }
  app.post('/api/session', async (req, res) => {
    if (
      agent?.browserKey &&
      !req.headers.cookie?.split(/;\s*/).includes('__Host-atom-window=' + agent.browserKey)
    )
      return res.code(403).send({ error: 'WINDOW' })
    if (
      req.headers.origin !== origin(req) ||
      req.headers['content-type'] !== 'application/json' ||
      typeof req.body !== 'object' ||
      !req.body ||
      Array.isArray(req.body) ||
      Object.keys(req.body).length
    )
      return res.code(403).send()
    const now = Date.now()
    for (const [id, session] of sessions) if (session.expiry <= now) sessions.delete(id)
    const previous = token(req)
    const session = (owner: string) => ({
      generation: runtime?.enabled ?? false,
      remaining: runtime?.available(owner) ?? 0,
      csrf: sessions.get(owner)!.csrf,
    })
    if (previous && valid(previous)) return session(previous)
    if (sessions.size >= 128) return res.code(429).send()
    const key = randomBytes(32).toString('hex')
    const csrf = randomBytes(32).toString('hex')
    sessions.set(key, { expiry: now + 900000, csrf })
    res.header(
      'set-cookie',
      '__Host-atom=' + key + '; Max-Age=900; Path=/; Secure; HttpOnly; SameSite=Strict',
    )
    return session(key)
  })
  if (hosted || agent?.interactive)
    app.get('/api/templates/t1', async (req, res) => {
      const owner = token(req)
      if (!owner || !valid(owner)) return res.code(401).send()
      const template = JSON.parse(
        await readFile(new URL('../validation/m1/t1-template.json', import.meta.url), 'utf8'),
      )
      const hash = createHash('sha256').update(template.item.code).digest('hex')
      ensure(
        hash === '4b6888aa8c49ceb7cfc30c80078bbab5f29da3ec1732006d140a585045213ac9' &&
          template.item.hash === hash &&
          template.status.delivery.hash === hash,
        'INVALID_TEMPLATE',
      )
      return template
    })
  app.get('/api/examples', async (req, res) => {
    const owner = token(req)
    if (!owner || !valid(owner)) return res.code(401).send()
    return examples
  })
  app.post('/api/runs', { bodyLimit: 192 * 1024 }, async (req, res) => {
    const { owner, service } = access(req)
    if (hosted && (req.body as { debug?: unknown } | null)?.debug)
      return res.code(403).send({ error: 'DEBUG_UNAVAILABLE' })
    return res.code(202).send(service.submit(owner, req.body))
  })
  type RunParams = { Params: { runId: string } }
  if (agent?.interactive) {
    if (!hosted) {
      app.get<RunParams>('/api/runs/:runId/debug', async (req, res) => {
        const { owner, service } = access(req)
        const { ttl, turns } = service.run(owner, req.params.runId).debugTurns()
        res.header('x-atom-debug-ttl', Math.min(ttl, sessions.get(owner)!.expiry - Date.now()))
        return turns
      })
      app.post<RunParams>('/api/runs/:runId/debug/clear', async (req) => {
        const { owner, service } = access(req)
        fields(req.body, [])
        service.run(owner, req.params.runId).clearDebug()
        return { cleared: true }
      })
    }
  }
  type SubmissionParams = { Params: { requestId: string } }
  app.get<RunParams>('/api/runs/:runId', async (req) => {
    const { owner, service } = access(req)
    return service.run(owner, req.params.runId).status()
  })
  app.get<SubmissionParams>('/api/run-requests/:requestId', async (req) => {
    const { owner, service } = access(req)
    return service.lookup(owner, req.params.requestId)
  })
  app.post<SubmissionParams>('/api/run-requests/:requestId/cancel', async (req) => {
    const { owner, service } = access(req)
    fields(req.body, [])
    return service.cancel(owner, req.params.requestId)
  })
  app.post<RunParams>('/api/runs/:runId/cancel', async (req) => {
    const { owner, service } = access(req)
    fields(req.body, [])
    const run = service.run(owner, req.params.runId)
    run.cancel()
    return run.status()
  })
  app.post<{ Params: { runId: string; probeId: string } }>(
    '/api/runs/:runId/probes/:probeId/claim',
    async (req) => {
      const { owner, service } = access(req)
      return service.run(owner, req.params.runId).claim(req.params.probeId, req.body)
    },
  )
  app.post<RunParams>('/api/runs/:runId/observation', async (req) => {
    const { owner, service } = access(req)
    return service.run(owner, req.params.runId).observe(req.body)
  })
  for (const [path, body] of files) {
    app.get(path, async (_req, res) => {
      const type =
        path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/css'
      const policy =
        block +
        "frame-ancestors 'none'; style-src 'self'; script-src 'self'; img-src data:; " +
        "connect-src 'self'; frame-src " +
        (hosted ? "'self'" : 'https://*.preview.localhost:' + deskPort())
      return res
        .type(type + '; charset=utf-8')
        .header('content-security-policy', policy)
        .send(body)
    })
  }
  return app
}
