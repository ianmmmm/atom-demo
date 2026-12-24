import { readFileSync, readdirSync } from 'node:fs'
import type { FastifyInstance } from 'fastify'

/** Serve only the packaged workbench. Draft paths never resolve to static assets. */
export function mountSite(app: FastifyInstance) {
  const root = new URL('./dist/', import.meta.url)
  const page = readFileSync(new URL('index.html', root))
  app.get('/', async (_req, res) =>
    res
      .type('text/html; charset=utf-8')
      .header('referrer-policy', 'no-referrer')
      .header(
        'content-security-policy',
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'none'",
      )
      .send(page),
  )
  for (const name of readdirSync(new URL('assets/', root))) {
    if (!/^[\w-]+\.(?:js|css|svg)$/.test(name)) continue
    const bytes = readFileSync(new URL('assets/' + name, root))
    const type = name.endsWith('.css')
      ? 'text/css'
      : name.endsWith('.svg')
        ? 'image/svg+xml'
        : 'text/javascript'
    app.get('/assets/' + name, async (_req, res) => res.type(type).send(bytes))
  }
}
