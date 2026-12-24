import { strict as assert } from 'node:assert'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const source = new URL('./split.mjs', import.meta.url)
const revision = createHash('sha256').update(await readFile(source)).digest('hex')
const page = await readFile(new URL('./index.html', import.meta.url))
const port = Number(process.env.PORT || 10000)

/**
 * Start a trusted sample with its own temporary directory and explicit environment.
 * @returns {Promise<{boot:string,origin:string,startMs:number,stop:()=>Promise<void>}>}
 */
async function start() {
  const before = performance.now()
  const cwd = await mkdtemp(join(tmpdir(), 'split-'))
  const child = fork(source, [], { cwd, env: { NODE_ENV: 'production' }, execArgv: [] })
  const done = new Promise(resolve => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  let stopping = false
  const stop = async () => {
    stopping = true
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 1500)
    await done
    clearTimeout(hardStop)
    await rm(cwd, { recursive: true, force: true })
  }
  try {
    const [info] = await once(child, 'message', { signal: AbortSignal.timeout(12000) })
    assert(Number.isInteger(info.port) && info.port > 0 && info.port < 65536)
    assert.equal(typeof info.boot, 'string')
    child.on('error', () => { if (!stopping) process.exit(1) })
    child.on('exit', () => { if (!stopping) process.exit(1) })
    return { boot: info.boot, origin: 'http://127.0.0.1:' + info.port,
      startMs: Math.round(performance.now() - before), stop }
  } catch (error) {
    await stop()
    throw error
  }
}

/**
 * Limit all traffic to the one built-in endpoint. No client-supplied hosts.
 * @param {{origin:string,boot:string}} instance Trusted routing metadata.
 * @param {string} query URL query without the question mark.
 * @returns {Promise<{status:number,body:object}>} Checked upstream response.
 */
async function request(instance, query) {
  const result = await fetch(instance.origin + '/split?' + query, {
    signal: AbortSignal.timeout(4000), redirect: 'error'
  })
  const body = await result.json()
  if (result.status === 200) assert.equal(body.boot, instance.boot)
  else assert.equal(result.status, 400)
  return { status: result.status, body }
}

/** Check real loopback HTTP, including one non-divisible total and a rejected input.
 * @param {{origin:string,boot:string}} instance Expected process.
 * @returns {Promise<void>} Rejects on any unexpected value.
 */
async function check(instance) {
  for (const [total, people, each, extra] of [[12000,3,4000,0],[12000,4,3000,0],[100,3,33,1]]) {
    const response = await request(instance, 'totalCents=' + total + '&people=' + people)
    assert.deepEqual(response, { status: 200, body: { boot: instance.boot, eachCents: each, extraPeople: extra } })
  }
  assert.deepEqual(await request(instance, 'totalCents=12000&people=0'),
    { status: 400, body: { error: 'INVALID_SPLIT' } })
}

/** Exercise process replacement at startup, then expose only the second instance. */
async function main() {
  const first = await start()
  try {
    await check(first)
  } finally {
    await first.stop()
  }
  const active = await start()
  assert.notEqual(first.boot, active.boot)
  await check(active)
  const evidence = { sample: 'split-v1', revision, boot: active.boot,
    firstBoot: first.boot, startsMs: [first.startMs, active.startMs], checksPerBoot: 4 }
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 8000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
    res.setHeader('content-type', 'application/json; charset=utf-8')
    const send = (status, value) => res.writeHead(status).end(JSON.stringify(value))
    const url = req.url || ''
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, {error:'METHOD'})
    if (url.length > 256) return send(414, {error:'URL'})
    try {
      if (url === '/') return res.writeHead(200, {'content-type':'text/html; charset=utf-8'}).end(page)
      if (url === '/app.js') return res.writeHead(200, {'content-type':'text/javascript; charset=utf-8'}).end(await readFile(new URL('./app.js',import.meta.url)))
      if (url === '/healthz') return send(200, evidence)
      if (!url.startsWith('/api/split?')) return send(404, { error: 'NOT_FOUND' })
      const result = await request(active, url.slice('/api/split?'.length))
      return send(result.status, result.body)
    } catch {
      return send(503, {error:'UNAVAILABLE'})
    }
  })
  server.listen(port, '0.0.0.0')
  process.once('SIGTERM', async () => {
    server.close()
    await active.stop()
    process.exit(0)
  })
}

main().catch(() => {
  console.error('Node sample startup checks failed')
  process.exit(1)
})
