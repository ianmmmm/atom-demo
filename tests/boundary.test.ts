import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createGateway } from '../server/gateway.ts'

test('only the configured desk can issue sessions and retrieve verified examples', async (t) => {
  const app = await createGateway(4509)
  t.after(() => app.close())
  const host = 'desk.localhost:4509'
  const origin = 'https://' + host
  const preview = 'a'.repeat(32) + '.preview.localhost:4509'
  const issue = (name: string, from: string) =>
    app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { host: name, origin: from },
      payload: {},
    })
  const read = (name: string, url: string, cookie = '') =>
    app.inject({ method: 'GET', url, headers: { host: name, cookie } })
  for (const result of [
    await issue(host, 'https://' + preview),
    await issue(host, ''),
    await issue(preview, origin),
    await read('else.localhost:4509', '/'),
    await read(host, '/.env.local'),
    await read(host, '/api/examples'),
    await read(preview, '/api/examples'),
    await read(preview, '/shell/invalid'),
  ]) {
    assert.ok(result.statusCode >= 400 && result.statusCode < 500)
    assert.equal(result.headers['set-cookie'], undefined)
  }
  const ok = await issue(host, origin)
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.json().generation, false)
  const header = String(ok.headers['set-cookie'])
  for (const pattern of [/^__Host-atom=/, /HttpOnly/i, /Secure/, /SameSite=Strict/, /Path=\//])
    assert.match(header, pattern)
  assert.doesNotMatch(header, /Domain=/i)
  const token = header.split(';')[0]!
  const archive = await read(host, '/api/examples', token)
  assert.equal(archive.statusCode, 200)
  assert.equal(archive.json().length, 3)
  for (const item of archive.json()) {
    const expected = JSON.parse(
      await readFile('validation/cd/cloud-records/C-' + item.id + '.json', 'utf8'),
    )
    assert.equal(createHash('sha256').update(item.code).digest('hex'), expected.hash)
    assert.equal(item.hash, expected.hash)
  }
  assert.equal((await read(preview, '/api/examples', token)).statusCode, 404)
  const response = await read(preview, '/shell/' + 'b'.repeat(64))
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.doesNotMatch(response.body, /总额|人数无效|__Host-atom/)
  const rules = String(response.headers['content-security-policy']).split(';')
  const scripts = rules.find((rule) => rule.trim().startsWith('script-src '))!
  assert.equal(scripts.match(/'sha256-/g)?.length, 2)
  assert.doesNotMatch(scripts, /unsafe|self|https|blob/)
  assert.ok(rules.some((rule) => rule.trim() === "connect-src 'none'"))
  assert.ok(rules.some((rule) => rule.trim() === "form-action 'none'"))
})

test('generated apps own their layout while archive styling and script policy remain intact', async (t) => {
  const cloud = await createGateway(4509, undefined, undefined, {
    limits: { total: 1, day: 1, tokens: 65536 },
    model: {
      model: 'offline',
      async send() {
        throw Error('unexpected call')
      },
    },
  })
  const archive = await createGateway(4509)
  t.after(() => cloud.close())
  t.after(() => archive.close())
  const url = '/shell/' + 'b'.repeat(64)
  const headers = { host: 'a'.repeat(32) + '.preview.localhost:4509' }
  const app = await cloud.inject({ method: 'GET', url, headers })
  const sample = await archive.inject({ method: 'GET', url, headers })
  assert.equal(app.statusCode, 200)
  assert.equal(app.headers['content-security-policy'], sample.headers['content-security-policy'])
  const style = (body: string) => body.match(/<style[^>]*>(.*?)<\/style>/)?.[1] ?? ''
  assert.match(app.body, /data-theme="app-v1"/)
  assert.match(style(sample.body), /420px/)
  assert.doesNotMatch(style(app.body), /420px|button|input|#app/)
})

test('client assets do not contain deployment configuration or the environment canary', async () => {
  for (const path of await readdir('dist', { recursive: true })) {
    if (!/\.(js|css|html)$/.test(path)) continue
    const data = await readFile('dist/' + path, 'utf8')
    assert.doesNotMatch(data, /ATOM_TEST_PRIVATE_846107|\.env\.local|BEGIN PRIVATE KEY|Bearer sk-/)
  }
})
