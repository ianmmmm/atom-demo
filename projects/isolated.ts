import { fork } from 'node:child_process'
import { ensure, Fault } from '../server/agent/guard.ts'

let activeCollections = 0

/** Run a single fixed platform worker with a clean environment and a bounded lifetime. Never pass a user program as the entry point. */
export function runWorker(
  kind: 'browser-compiler' | 'collection',
  input: object,
  signal: AbortSignal,
): Promise<unknown> {
  ensure(!signal.aborted, 'CANCELLED')
  const compiler = kind === 'browser-compiler'
  ensure(compiler || activeCollections < 3, 'PREVIEW_BUSY', 503)
  const dev = import.meta.url.endsWith('.ts')
  const file = new URL(
    './' + (compiler ? 'frontend' : 'managed') + (dev ? '.ts' : '.js'),
    import.meta.url,
  )
  return new Promise((resolve, reject) => {
    const child = fork(file, ['--' + kind], {
      serialization: compiler ? 'advanced' : 'json',
      env: { GOMEMLIMIT: '120MiB', GOMAXPROCS: '1' },
      execArgv: ['--max-old-space-size=128', ...(dev ? ['--import', 'tsx'] : [])],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    if (!compiler) activeCollections++
    const abort = () => {
      child.kill('SIGKILL')
    }
    const started = Date.now()
    let timer = setTimeout(abort, compiler ? 30000 : 8000)
    signal.addEventListener('abort', abort, { once: true })
    let reply: unknown
    let extended = false
    child.on('message', (data: unknown) => {
      // Only the trusted compiler can signal its first registry request. Bound total wall time.
      if (compiler && data === 'npm-start' && !extended) {
        extended = true
        clearTimeout(timer)
        timer = setTimeout(abort, Math.max(0, started + 60000 - Date.now()))
        return
      }
      reply = data
    })
    child.once('error', abort)
    child.once('close', (code) => {
      if (!compiler) activeCollections--
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (signal.aborted) return reject(new Fault('CANCELLED'))
      if (code !== 0 || !reply) return reject(new Fault(compiler ? 'BUILD_FAILED' : 'RUNNER', 503))
      resolve(reply)
    })
    try {
      child.send(input, (err) => {
        if (err) abort()
      })
    } catch {
      abort()
    }
  })
}
