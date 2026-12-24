import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { ensure, Fault, fields, strictJSON } from '../../../server/agent/guard.ts'
import { candidate } from '../../../server/execution/candidate.ts'
import { unpack, type Bundle } from '../../../server/execution/direct/artifact.ts'
import { contract, parseContract, command, exercise } from '../../../server/execution/collection.ts'
import { compile } from '../../../server/execution/direct/build.ts'
import { invoke, type Row } from '../../../server/execution/direct/execute.ts'
import { parseAction, verify, type Action } from './policy.ts'

const token = process.env.RUNNER_TOKEN
ensure(
  token && token.length >= 32 && !process.env.PROJECT_DATABASE_URL && !process.env.CD_API_KEY,
  'CONFIG',
)
const expected = Buffer.from('Bearer ' + token)
const collections = process.env.B3_COLLECTIONS === 'enabled'
const boot = randomUUID()
let busy = false

/** Exercise real isolated Node handlers with synthetic data before releasing any bundle. */
async function smoke(bundle: Bundle, signal: AbortSignal) {
  let rows: Row[] = [{ id: randomUUID(), title: '已有', done: true }]
  const actions: Action[] = [
    { type: 'list' },
    { type: 'add', title: '新增' },
    { type: 'toggle', id: rows[0]!.id },
    { type: 'list' },
  ]
  for (const action of actions) {
    try {
      rows = verify('todo1', rows, action, await invoke(bundle, bundle, action, rows, signal))
    } catch (e) {
      if (
        e instanceof Fault &&
        ['RUNTIME_ACTION', 'BAD_RESULT', 'ROW_ID', 'INVALID_ROW'].includes(e.code)
      )
        throw new Fault('CONTRACT_' + action.type, 422)
      throw e
    }
  }
}

/** Only the trusted studio can submit an operator-reviewed hash or a previously verified artifact. */
async function processJob(build: boolean, data: unknown, signal: AbortSignal) {
  if (build) {
    fields(data, ['files', 'approvedHash'])
    const source = candidate(data.files)
    ensure(source.inputHash === data.approvedHash, 'STALE')
    const bundle = await compile(source, source.inputHash, signal)
    ensure(!/<\/style/i.test(bundle.css), 'STYLE')
    if (collections)
      await exercise(contract(source), (rows, action) =>
        invoke(bundle, bundle, action, rows, signal),
      )
    else await smoke(bundle, signal)
    return { bundle }
  }
  fields(data, [
    'bundle',
    'inputHash',
    'release',
    'rows',
    'action',
    ...(collections ? ['spec'] : []),
  ])
  const { inputHash, release, rows } = data
  ensure(
    typeof inputHash === 'string' &&
      typeof release === 'string' &&
      Array.isArray(rows) &&
      rows.length <= 50,
  )
  const bundle = unpack(data.bundle, { inputHash, release })
  const output = await invoke(
    bundle,
    { inputHash, release },
    collections
      ? command(parseContract(data.spec), data.action)
      : parseAction('todo1', data.action),
    rows,
    signal,
  )
  return { release, ...output }
}
createServer(async (req, res) => {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'application/json')
  try {
    if (req.method === 'GET' && req.url === '/healthz')
      return void res.end(JSON.stringify({ boot }))
    const actual = Buffer.from(req.headers.authorization ?? '')
    ensure(actual.length === expected.length && timingSafeEqual(actual, expected), 'DENIED', 403)
    ensure(
      req.method === 'POST' &&
        ['/build', '/execute'].includes(req.url ?? '') &&
        req.headers['content-type'] === 'application/json',
      'DENIED',
      403,
    )
    ensure(!busy, 'BUSY', 429)
    busy = true
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        ensure((bytes += chunk.length) <= 2097152, 'SIZE', 413)
        chunks.push(chunk)
      }
      const output = await processJob(
        req.url === '/build',
        strictJSON(Buffer.concat(chunks).toString()),
        controller.signal,
      )
      res.end(JSON.stringify(output))
    } finally {
      busy = false
    }
  } catch (e) {
    if (res.destroyed) return
    if (e instanceof Fault && (e.http === 422 || e.code === 'BUNDLE'))
      res.writeHead(422).end(JSON.stringify({ diagnostic: e.code }))
    else res.writeHead(e instanceof Fault ? e.http : 503).end('{}')
  }
}).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')
