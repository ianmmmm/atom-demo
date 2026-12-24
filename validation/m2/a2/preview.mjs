import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
const { default: api } = await import(pathToFileURL(resolve('backend/api.mjs')).href)
const rows = []
const store = {
  async list() {
    return structuredClone(rows)
  },
  async add(record) {
    rows.push({ ...record, id: randomUUID() })
  },
  async patch(id, patch) {
    Object.assign(
      rows.find((r) => r.id === id),
      patch,
    )
  },
}
const files = new Map([
  [
    '/',
    [
      'text/html',
      '<!doctype html><iframe title="preview" sandbox="allow-scripts" width="880" height="620"></iframe><script src="/host.js"></script>',
    ],
  ],
  ['/host.js', ['text/javascript', await readFile(new URL('./host.js', import.meta.url))]],
  [
    '/frame',
    [
      'text/html',
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/client.js"></script>',
    ],
  ],
  ['/client.js', ['text/javascript', await readFile('frontend/client.js')]],
  ['/style.css', ['text/css', await readFile('frontend/style.css')]],
])
/** Expose one private loopback endpoint and synthetic rows for the browser check. */
const app = createServer(async (req, res) => {
  const frame = req.url === '/frame'
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; worker-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; " +
      (frame
        ? "frame-ancestors 'self'; sandbox allow-scripts"
        : "connect-src 'self'; frame-src 'self'; frame-ancestors 'none'"),
  )
  const file = files.get(req.url)
  if (file && req.method === 'GET')
    return res.writeHead(200, { 'content-type': file[0] + '; charset=utf-8' }).end(file[1])
  if (
    req.url !== '/tasks' ||
    req.method !== 'POST' ||
    req.headers['content-type'] !== 'application/json'
  )
    return res.writeHead(404).end()
  try {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 1024) throw Error('size')
    }
    const result = await api(JSON.parse(body), store)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
  } catch {
    res.writeHead(400).end()
  }
})
process.once('disconnect', () => app.close())
app.listen(0, '127.0.0.1', () => process.send({ port: app.address().port }))
