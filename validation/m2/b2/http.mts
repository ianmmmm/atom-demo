import { createServer } from 'node:http'
import { probe } from './probe.mts'

/** A public read-only snapshot. No dynamic job, command, environment, path or URL parameters. */
export function server(report: object) {
  const json = JSON.stringify(report, null, 2) + '\n'
  return createServer((req, res) => {
    const health = req.url === '/healthz'
    const known = health || req.url === '/' || req.url === '/report'
    const status = !known ? 404 : req.method === 'GET' || req.method === 'HEAD' ? 200 : 405
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    })
    res.end(status !== 200 ? '{}' : health ? '{"ok":true}' : json)
  })
}

if (import.meta.main) {
  const commit = process.env.RENDER_GIT_COMMIT
  const metadata = {
    policy: 'b2-linux-preflight-v1',
    commit: commit?.match(/^[0-9a-f]{40}$/)?.[0],
    started: new Date().toISOString(),
  }
  let result
  try {
    result = probe()
  } catch {
    result = { decision: 'probe_failed', executionEnabled: false }
  }
  server({ ...metadata, ...result }).listen(Number(process.env.PORT ?? 10000), '0.0.0.0')
}
