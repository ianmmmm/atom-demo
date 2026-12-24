import { randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { ensure, Fault, fields, strictJSON } from '../../../server/agent/guard.ts'
import { unpack } from '../../../server/execution/direct/artifact.ts'
import { invoke } from '../../../server/execution/direct/execute.ts'
import { catalog, isSample, parseAction, type Sample } from './policy.ts'

const read = (file: string) => readFileSync(file, 'utf8')
const manifest = JSON.parse(read('releases/manifest.json'))
const style = read('frame.css')
const releases = new Map(
  (Object.keys(catalog) as Sample[]).map((name) => [
    name,
    unpack(strictJSON(read('releases/' + name + '.json')), {
      inputHash: catalog[name],
      release: manifest[name],
    }),
  ]),
)
const token = process.env.RUNNER_TOKEN
ensure(token && token.length >= 32 && !process.env.PROJECT_DATABASE_URL, 'CONFIG')
const expected = Buffer.from('Bearer ' + token)
const boot = randomUUID()
let busy = false

/** Stateless, authenticated runner. Only reviewed handlers receive a per-call copy of rows. */
createServer(async (req, res) => {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'application/json')
  try {
    if (req.method === 'GET' && req.url === '/healthz')
      return void res.end(JSON.stringify({ boot }))
    const actual = Buffer.from(req.headers.authorization ?? '')
    ensure(actual.length === expected.length && timingSafeEqual(actual, expected), 'DENIED', 403)
    const open = req.url === '/open'
    ensure(
      req.method === 'POST' &&
        (open || req.url === '/execute') &&
        req.headers['content-type'] === 'application/json',
      'DENIED',
      403,
    )
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      ensure((bytes += chunk.length) <= 65536, 'SIZE', 413)
      chunks.push(chunk)
    }
    const input = strictJSON(Buffer.concat(chunks).toString())
    fields(input, open ? ['sample', 'release'] : ['sample', 'release', 'rows', 'action'])
    const { sample, release, rows } = input
    ensure(isSample(sample))
    const bundle = releases.get(sample)!
    ensure(release === bundle.release, 'BAD_RELEASE', 409)
    if (open)
      return void res.end(
        JSON.stringify({
          release,
          client: Buffer.from(bundle.js).toString('base64'),
          style: bundle.css + '\n' + style,
        }),
      )
    ensure(Array.isArray(rows) && rows.length <= 50)
    const action = parseAction(sample, input.action)
    ensure(!busy, 'BUSY', 429)
    busy = true
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const output = await invoke(
        bundle,
        { inputHash: catalog[sample], release },
        action,
        rows,
        controller.signal,
      )
      res.end(JSON.stringify({ release, ...output }))
    } finally {
      busy = false
    }
  } catch (e) {
    if (!res.destroyed) res.writeHead(e instanceof Fault ? e.http : 503).end('{}')
  }
}).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')
