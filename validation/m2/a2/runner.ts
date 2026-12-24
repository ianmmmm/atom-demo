import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, copyFile, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { digest, ensure } from '../../../server/agent/guard.ts'
import type { Candidate } from '../../../server/execution/candidate.ts'
import type { Request } from '../../../server/execution/checks.ts'
import { probe, type Observation } from './probe.ts'
import { memory, workers } from './limits.ts'

const platform = resolve('validation/m2/a2')
export type Control = 'cancel' | 'timeout'
export type Trace = Observation & {
  starts: number
  elapsedMs?: number
  peakBytes?: number
  typeMs?: number
  bundleMs?: number
  diagnostic?: string
  ready?: boolean
  forced?: boolean
  remainingProcesses?: number
  removed?: boolean
  clientHash?: string
  serverHash?: string
  failure?: string
  exitCode?: number | null
}

/** Supervise one process group. Discard arbitrary output, retaining only typed diagnostics. */
function start(path: string, args: string[], cwd: string, signal: AbortSignal, t: Trace) {
  signal.throwIfAborted()
  const child = fork(path, args, {
    cwd,
    detached: true,
    silent: true,
    execArgv: ['--max-old-space-size=216'],
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: cwd,
      NODE_ENV: 'production',
      GOMAXPROCS: '1',
      UV_THREADPOOL_SIZE: '2',
    },
  })
  let output = ''
  const capture = (chunk: Buffer) => {
    if (output.length < 3000) output += chunk.toString().slice(0, 3000)
  }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  let timer: NodeJS.Timeout | undefined
  const kill = (sig: NodeJS.Signals) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      process.kill(-child.pid, sig)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') t.failure = 'STOP_FAILED'
    }
  }
  const stop = () => {
    if (timer) return
    kill('SIGTERM')
    timer = setTimeout(() => {
      t.forced = true
      kill('SIGKILL')
    }, 800)
  }
  const exit = new Promise<number | null>((done) => {
    child.once('error', () => {
      t.failure = 'CHILD_ERROR'
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      done(code)
    })
  })
  signal.addEventListener('abort', stop, { once: true })
  return {
    exit,
    ready: async () => {
      const [message] = await Promise.race([
        once(child, 'message', { signal }),
        exit.then(() => {
          throw Error('EARLY_EXIT')
        }),
      ])
      return message
    },
    diagnostic: () => output.match(/error (TS\d+):/)?.[1],
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) stop()
      await exit
    },
  }
}

/** Materialize a fresh snapshot only after its exact catalog digest has been checked. */
async function prepare(dir: string, c: Candidate) {
  for (const f of c.files) {
    const path = join(dir, f.path)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, f.source, { flag: 'wx' })
  }
  await copyFile(join(platform, 'entry.tsx.in'), join(dir, 'entry.tsx'))
  await copyFile('validation/m2/a1/template.d.ts', join(dir, 'template.d.ts'))
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        jsx: 'react-jsx',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
        types: [],
        allowImportingTsExtensions: true,
        noEmit: true,
      },
    }),
  )
}

/** Build, execute and inspect one trusted candidate. Never return success before cleanup. */
export async function execute(
  r: Request,
  c: Candidate,
  signal: AbortSignal,
  t: Trace,
  control?: Control,
  cancel?: () => void,
): Promise<unknown> {
  const started = Date.now()
  t.starts++
  const dir = await mkdtemp(resolve('jobs', 'run-'))
  const sample = () => {
    const m = memory()
    if (m !== null) t.peakBytes = Math.max(t.peakBytes ?? 0, m)
  }
  sample()
  const timer = setInterval(sample, 150)
  try {
    if (control) {
      t.phase = 'control'
      const child = start(join(platform, 'stall.mjs'), [control], dir, signal, t)
      try {
        t.ready = (await child.ready()).ready === true
        if (control === 'cancel') cancel?.()
        await child.exit
        signal.throwIfAborted()
        throw Error('UNEXPECTED_EXIT')
      } finally {
        await child.close()
      }
    }
    t.phase = 'typecheck'
    await prepare(dir, c)
    const compiler = start(
      resolve('node_modules/typescript/bin/tsc'),
      ['--project', 'tsconfig.json', '--pretty', 'false'],
      dir,
      signal,
      t,
    )
    const code = await compiler.exit
    signal.throwIfAborted()
    t.typeMs = Date.now() - started
    if (code !== 0) {
      t.diagnostic = compiler.diagnostic()
      t.exitCode = code
      ensure(t.diagnostic === 'TS2322', 'TYPECHECK_FAILED')
      return { ...r, status: 'code_error', stage: 'compile' }
    }
    t.phase = 'bundle'
    const build = start(join(platform, 'builder.mjs'), [], dir, signal, t)
    const bundled = await build.exit
    signal.throwIfAborted()
    ensure(
      bundled === 0 && (await readFile(join(dir, 'bundled'), 'utf8')) === 'ok',
      'BUNDLE_FAILED',
    )
    t.bundleMs = Date.now() - started - t.typeMs
    const read = (file: string) => readFile(join(dir, file), 'utf8')
    t.clientHash = digest(
      JSON.stringify([await read('frontend/client.js'), await read('frontend/style.css')]),
    )
    t.serverHash = digest(await read('backend/api.mjs'))
    t.phase = 'server'
    const server = start(join(platform, 'preview.mjs'), [], dir, signal, t)
    try {
      const { port } = await server.ready()
      ensure(Number.isInteger(port) && port > 0 && port <= 65535)
      const issue = await probe(port, t, signal)
      if (issue) return { ...r, status: 'code_error', stage: issue }
      return {
        ...r,
        status: 'passed',
        clientHash: t.clientHash,
        serverHash: t.serverHash,
        stages: ['compile', 'runtime', 'mount', 'interaction'],
      }
    } finally {
      await server.close()
    }
  } catch (e) {
    if (!signal.aborted)
      t.failure ??=
        e instanceof Error && /^[A-Z_]{2,40}$/.test(e.message) ? e.message : 'CHECK_FAILED'
    throw e
  } finally {
    clearInterval(timer)
    sample()
    await rm(dir, { recursive: true, force: true })
    t.removed = await stat(dir).then(
      () => false,
      (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
        return true
      },
    )
    for (let i = 0; i < 20 && workers() > 0; i++) await wait(100)
    t.remainingProcesses = workers()
    t.elapsedMs = Date.now() - started
    ensure(t.removed && t.remainingProcesses === 0, 'CLEANUP_FAILED')
  }
}
