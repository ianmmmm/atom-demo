import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGateway } from '../server/gateway.ts'
import { hostedAgent } from '../server/cloud.ts'

test('Northflank • runtime-only secrets, anonymous session, restricted host and sandbox', async (t) => {
  const host = 'web--atom--sample.region.code.run'
  const origin = 'https://' + host
  const credentials = {
    API_URL: 'https://model.invalid/v1',
    MODEL: 'example',
    CD_API_KEY: 'ATOM_TEST_PRIVATE_846107',
  }
  assert.equal(hostedAgent({}), undefined)
  assert.throws(() => hostedAgent({ MODEL: 'example' }), /CONFIG/)
  const agent = hostedAgent(credentials)!
  agent.model.send = async () => assert.fail('unexpected model request')
  const app = await createGateway(8080, undefined, [], agent, true)
  t.after(() => app.close())
  const get = (url: string, target = host) =>
    app.inject({ method: 'GET', url, headers: { host: target } })
  assert.equal((await get('/healthz', 'internal')).statusCode, 200)
  assert.equal((await get('/', host + '.invalid')).statusCode, 404)
  const index = await get('/')
  assert.match(index.body, /data-hosted="true"/)
  assert.doesNotMatch(index.body, /ATOM_TEST_PRIVATE|model\.invalid/)
  for (const path of ['/api/runs/id/debug', '/.env.local', '/observe', '/server/hosted.js']) {
    assert.equal((await get(path)).statusCode, 404)
  }
  const shell = await get('/shell/' + 'b'.repeat(64))
  const policy = String(shell.headers['content-security-policy'])
  assert.match(policy, /sandbox allow-scripts allow-forms;/)
  assert.doesNotMatch(policy, /allow-same-origin/)
  assert.match(policy, /connect-src 'none'/)
  assert.ok(shell.body.includes('data-desk="' + origin + '"'))
  const session = (from: string) =>
    app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { host, origin: from },
      payload: {},
    })
  assert.equal((await session('null')).statusCode, 403)
  assert.equal((await session('https://another.code.run')).statusCode, 403)
  const grant = await session(origin)
  assert.equal(grant.json().generation, true)
  const cookie = String(grant.headers['set-cookie']).split(';')[0]!
  const res = await app.inject({
    method: 'POST',
    url: '/api/runs',
    headers: { host, origin, cookie, 'x-atom-csrf': grant.json().csrf },
    payload: { debug: true, goal: 'test', requestId: 'test' },
  })
  assert.equal(res.statusCode, 403)
  assert.match(res.body, /DEBUG_UNAVAILABLE/)
})
