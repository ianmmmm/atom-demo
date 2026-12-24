import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Checks, type Request } from '../../../server/execution/checks.ts'
import { TEMPLATE, templateSpec } from '../../../server/execution/candidate.ts'
import { digest, ensure } from '../../../server/agent/guard.ts'
import { samples } from '../../../tests/execution-fixture.ts'
import { execute, type Trace, type Control } from './runner.ts'
import { limits } from './limits.ts'

const keys = {
  todo: '4434649bcbad76395985426084be07b586ecf158fb1f637701f442dab503e2e7',
  compile: '387edabf2af0003489ddae27f60e5b80b4a206c9926074fdecb977fc11a3ecd9',
  runtime: 'fd7eedc10c90f10fee6c47553faf465d1ead9878d3837f3fe6b856f9218b80a6',
  mount: 'e957b1c0baf5c14f00d9e0d8e9ffa50cdd4d7b4c98d6729c2fbba5e1cc9c3b1f',
  interaction: 'be1da5d55bf9dadb565c95f3b55ad0b99fa95598b288374736109d873d3aad5e',
}
type Name = keyof typeof keys | Control
const scope = { owner: 'fixed', projectId: 'a2' }
const catalog = new Map(Object.entries(samples))
for (const [key, value] of Object.entries(keys))
  ensure(catalog.get(key)?.inputHash === value, 'FIXTURE_MISMATCH')
const content = (name: string) => readFileSync(name, 'utf8')
const lock = content('package-lock.json')
const installed = JSON.parse(lock).packages
for (const [name, version] of Object.entries(templateSpec.packages)) {
  ensure(installed['node_modules/' + name]?.version === version, 'LOCK_MISMATCH')
}
const adapter = (...files: string[]) =>
  digest(JSON.stringify(files.map((f) => content('validation/m2/a2/' + f))))
const metadata = {
  version: 2,
  boot: randomUUID(),
  started: new Date().toISOString(),
  node: process.version,
  commit: process.env.RENDER_GIT_COMMIT?.match(/^[a-f0-9]{40}$/)?.[0],
  template: templateSpec,
  lockHash: digest(lock),
  dockerfileHash: adapter('Dockerfile'),
  adapterHash: adapter(
    'entry.tsx.in',
    'builder.mjs',
    'preview.mjs',
    'host.js',
    '../a1/template.d.ts',
  ),
  policyHash: adapter(
    'probe.ts',
    'runner.ts',
    'service.ts',
    'limits.ts',
    '../../../server/execution/checks.ts',
    '../../../server/execution/candidate.ts',
  ),
}
const reports: Array<{ name: Name; trace: Trace; result?: unknown; verified?: boolean }> = []
let phase = 'running'
let active = 0,
  maximum = 0
let drain: Promise<void> = Promise.resolve()
let cancelCurrent: (() => void) | undefined
const scheduler = new Checks(
  (owner, project, name) =>
    owner === scope.owner && project === scope.projectId
      ? catalog.get(name === 'cancel' || name === 'timeout' ? 'todo' : name)
      : undefined,
  (r, c, signal) => {
    const current = reports.at(-1)!
    ensure(!active && current.name === r.versionId && c.inputHash === r.inputHash)
    const control =
      current.name === 'cancel' || current.name === 'timeout' ? current.name : undefined
    maximum = Math.max(maximum, ++active)
    const task = execute(r, c, signal, current.trace, control, cancelCurrent)
    drain = task
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        active--
      })
    return task
  },
)

/** Reserve once, retry the same request, and join cleanup even on cancellation or timeout. */
async function run(name: Name): Promise<void> {
  const control = name === 'cancel' || name === 'timeout'
  const request: Request = {
    projectId: scope.projectId,
    versionId: name,
    checkId: randomUUID(),
    inputHash: keys[control ? 'todo' : name],
    template: TEMPLATE,
    deadline: Date.now() + (name === 'timeout' ? 4500 : 175000),
  }
  const trace: Trace = { starts: 0 }
  const record: (typeof reports)[number] = { name, trace }
  reports.push(record)
  console.info('A2 start', name)
  cancelCurrent = () => scheduler.cancel(scope, request.checkId)
  const done = scheduler.submit(scope, request)
  ensure(scheduler.submit(scope, request) === done)
  const result = await done
  await drain
  cancelCurrent = undefined
  record.result = result
  const cleaned = trace.removed === true && trace.remainingProcesses === 0 && trace.starts === 1
  const matched =
    name === 'todo'
      ? result.status === 'passed'
      : name === 'cancel'
        ? result.status === 'cancelled' && trace.ready
        : name === 'timeout'
          ? result.status === 'timeout' && trace.ready && trace.forced
          : result.status === 'code_error' && result.stage === name
  const expectedRender = name !== 'runtime' || trace.reactError === 'FIXTURE_RENDER_THROW'
  record.verified = !!(cleaned && matched && expectedRender && !trace.failure)
  console.info(
    'A2 finish',
    name,
    JSON.stringify({ verified: record.verified, status: result.status, ...trace }),
  )
  ensure(cleaned, 'CLEANUP_FAILED')
}

/** The public server has no job submission endpoint. Run only this fixed batch at boot. */
async function batch(): Promise<void> {
  for (const name of [
    'cancel',
    'timeout',
    'compile',
    'todo',
    'runtime',
    'mount',
    'interaction',
  ] as const)
    await run(name)
  phase = reports.every((item) => item.verified) ? 'complete' : 'failed'
  console.info('A2 batch', phase)
}
const html = content('validation/m2/a2/index.html')
const ui = content('validation/m2/a2/report.js')
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  )
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
  if (req.url === '/')
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
  if (req.url === '/report.js')
    return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(ui)
  res.setHeader('content-type', 'application/json')
  if (req.url === '/healthz') return res.end(JSON.stringify({ phase, boot: metadata.boot }))
  if (req.url === '/report')
    return res.end(JSON.stringify({ metadata, phase, maximum, active, limits: limits(), reports }))
  return res.writeHead(404).end()
})
server.listen(Number(process.env.PORT || 10000), '0.0.0.0', () => {
  void batch().catch(() => {
    phase = 'failed'
    console.error('A2 stopped')
  })
})
process.once('SIGTERM', () => {
  cancelCurrent?.()
  server.close()
})
