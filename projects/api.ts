import { browserId } from './background.ts'
import { Versions } from './versions.ts'
import { randomUUID } from 'node:crypto'
import type { Preview } from './preview.ts'
import Fastify, { type FastifyRequest } from 'fastify'
import { digest, ensure, Fault, fields, strictJSON } from '../server/agent/guard.ts'
import { ProjectService } from './service.ts'

const cookie = (req: FastifyRequest) =>
  /(?:^|;\s*)__Host-atom-b1=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
type Params = { Params: Record<string, string> }

/** Same-origin JSON API. Optional reviewed previews require the same ownership and CSRF checks. */
export function createProjectApi(
  host: string,
  service: ProjectService,
  preview?: Preview | Versions,
) {
  ensure(
    !preview ||
      service.mode === 'sample' ||
      ((service.dynamic || service.background) && preview instanceof Versions),
    'CONFIG',
  )
  ensure(/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(host), 'CONFIG')
  const app = Fastify({ logger: false, bodyLimit: 32768, requestTimeout: 10000 })
  const store = service.store
  // A tab opened for a sample must never silently submit a paid request after a redeploy.
  const csrf = (token: string) => digest('b1-csrf:' + service.mode + ':' + token)
  const limits = new Map<string, { start: number; count: number }>()
  const limit = (key: string, maximum: number) => {
    const now = Date.now()
    const current = limits.get(key)
    if (!current || current.start <= now - 60000) {
      if (limits.size > 1024)
        for (const [id, value] of limits) if (value.start <= now - 60000) limits.delete(id)
      ensure(limits.size < 4096, 'RATE', 429)
      limits.set(key, { start: now, count: 1 })
    } else ensure(++current.count <= maximum, 'RATE', 429)
  }
  app.addHook('onClose', async () => service.close())
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, raw, done) => {
    try {
      done(
        null,
        strictJSON(
          typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw),
        ),
      )
    } catch {
      done(new Fault('INVALID_JSON'))
    }
  })
  app.setErrorHandler((error, _req, res) => {
    if (error instanceof Fault) return res.code(error.http).send({ error: error.code })
    if (error instanceof Error && 'statusCode' in error && error.statusCode === 413)
      return res.code(413).send({ error: 'TOO_LARGE' })
    return res.code(503).send({ error: 'UNAVAILABLE' })
  })
  app.addHook('onRequest', async (req, res) => {
    res.headers({
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    })
    if (req.method === 'GET' && req.url === '/healthz') return
    ensure(req.headers.host === host && !req.url.includes('?'), 'NOT_FOUND', 404)
    if (req.method === 'POST') {
      ensure(
        req.headers.origin === 'https://' + host &&
          req.headers['content-type'] === 'application/json',
        'ORIGIN',
        403,
      )
      limit('write', 240)
    }
  })
  function owner(req: FastifyRequest) {
    const token = cookie(req)
    ensure(token, 'SESSION', 401)
    if (req.method === 'POST') ensure(req.headers['x-atom-csrf'] === csrf(token), 'CSRF', 403)
    const id = digest(token)
    limit(id, 240)
    return id
  }
  if (service.background?.reviewer)
    app.post('/api/operator', async (req) =>
      service.background!.review(req.headers.authorization, req.body),
    )
  else if (service.dynamic)
    app.post('/api/operator', { bodyLimit: 1200000 }, async (req) =>
      service.dynamic!.exchange(req.headers.authorization, req.body),
    )
  const boot = randomUUID()
  app.get('/healthz', async () => ({ ok: true, ...(preview instanceof Versions ? { boot } : {}) }))
  app.post('/api/b1/session', async (req, res) => {
    fields(req.body, [])
    limit('session', 60)
    const old = cookie(req)
    const token = await store.session(old)
    if (token !== old)
      res.header(
        'set-cookie',
        '__Host-atom-b1=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000',
      )
    return {
      ...(preview ? { preview: true } : {}),
      ...(preview instanceof Versions ? { versions: true } : {}),
      csrf: csrf(token),
      generation: service.background?.allowed(digest(token)) ?? service.enabled,
      ...(service.mode === 'unified' ? { unified: true } : {}),
      ...(service.background ? { browserId: browserId(digest(token)) } : {}),
      sample: service.mode === 'sample',
      ...(service.dynamic
        ? { dynamic: true, ...(service.dynamic.collections ? { collections: true } : {}) }
        : {}),
    }
  })
  app.get('/api/b1/projects', async (req) => store.list(owner(req)))
  app.post('/api/b1/requests', async (req, res) =>
    res.code(202).send(await service.submit(owner(req), req.body)),
  )
  app.get<Params>('/api/b1/requests/:request', async (req) =>
    store.lookup(owner(req), req.params.request!),
  )
  app.post<Params>('/api/b1/runs/:id/cancel', async (req) => {
    fields(req.body, [])
    return service.cancel(owner(req), req.params.id!)
  })
  app.get<Params>('/api/b1/projects/:id/events/:after', async (req) => {
    ensure(/^\d{1,10}$/.test(req.params.after!), 'CURSOR')
    return store.timeline(owner(req), req.params.id!, Number(req.params.after))
  })
  app.get<Params>('/api/b1/projects/:id/snapshots/:snapshot', async (req) =>
    store.snapshot(owner(req), req.params.id!, req.params.snapshot!),
  )
  if (preview)
    app.post<Params>('/api/b1/projects/:id/snapshots/:snapshot/preview', async (req) => {
      const user = owner(req)
      const project = req.params.id!
      const draft = await store.snapshot(user, project, req.params.snapshot!)
      return preview.request(user, project, draft, req.body)
    })
  return app
}
