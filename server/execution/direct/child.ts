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
      })
    }
    proc.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (problem || code !== 0) reject(new Fault(problem ?? failure, 503))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    proc.stdin.end(input)
  })
}
