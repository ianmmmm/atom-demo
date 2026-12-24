import { spawn } from 'node:child_process'
import { Fault, ensure } from '../../agent/guard.ts'

type Options = {
  cwd: string
  input?: string
  maxBytes: number
  timeout: number
  signal: AbortSignal
  failure: string
}
/** Strip source excerpts, absolute paths and free-form compiler messages. */
export function typeLocations(stdout: string): string {
  const matches = stdout.match(
    /^(?:client|shared|server)\/[A-Za-z0-9_./-]+\.tsx?\(\d+,\d+\): error TS\d+/gm,
  )
  return matches?.slice(0, 4).join(', ').slice(0, 400) ?? ''
}
/** Start one fixed command in a separate process group. Settle only after its pipes have closed. */
export function child(executable: string, args: string[], opts: Options): Promise<string> {
  const { cwd, input, timeout, maxBytes, signal, failure } = opts
  ensure(process.platform === 'linux' && process.getuid?.() !== 0, 'HOST')
  ensure(!signal.aborted, 'CANCELLED')
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, args, {
      cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: cwd,
        NODE_ENV: 'production',
        GOMAXPROCS: '1',
        UV_THREADPOOL_SIZE: '2',
      },
    })
    let bytes = 0,
      problem: string | undefined
    const chunks: Buffer[] = []
    const failures: Record<number, string> = {
      31: 'PID',
      32: 'PERMISSIONS',
      33: 'ENVIRONMENT',
      34: 'NETWORK_READ',
      35: 'NETWORK',
      36: 'PROTOCOL',
      37: 'IMPORT',
      38: 'ACTION',
      39: 'PARENT_REACHABLE',
    }
    let startup = 'STARTUP'
    function stop(code: string) {
      if (problem) return
      problem = code
      if (proc.pid)
        try {
          process.kill(-proc.pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') problem = 'CLEANUP_FAILED'
        }
    }
    const abort = () => stop('CANCELLED')
    const timer = setTimeout(() => stop('TIMEOUT'), timeout)
    signal.addEventListener('abort', abort, { once: true })
    proc.once('error', () => stop('LAUNCH_FAILED'))
    proc.stdin.on('error', () => stop('INPUT_FAILED'))
    for (const pipe of [proc.stdout, proc.stderr]) {
      pipe.on('error', () => stop('PIPE_FAILED'))
      pipe.on('data', (data: Buffer) => {
        bytes += data.length
        if (bytes > maxBytes) stop('OUTPUT_LIMIT')
        else if (pipe === proc.stdout) chunks.push(data)
        else if (failure === 'RUNTIME') {
          const log = data.toString('utf8')
          if (log.includes('unshare:')) startup = 'NAMESPACE'
          if (log.includes('ERR_ACCESS_DENIED')) startup = 'ACCESS'
          if (log.includes('ERR_MODULE_NOT_FOUND')) startup = 'MISSING'
          if (log.includes('Operation not permitted')) startup = 'PERMISSION_DENIED'
        }
      })
    }
    proc.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      const detail = failure === 'RUNTIME' ? 'RUNTIME_' + (failures[code ?? 0] ?? startup) : failure
      if (!problem && code !== 0 && failure === 'TYPECHECK')
        return reject(
          new Fault('TYPECHECK ' + typeLocations(Buffer.concat(chunks).toString('utf8')), 422),
        )
      if (problem || code !== 0) reject(new Fault(problem ?? detail, 503))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    proc.stdin.end(input)
  })
}
