import { fork } from 'node:child_process'
import { posix } from 'node:path'
import { createRequire } from 'node:module'
import { build, type Loader } from 'esbuild'
import { digest, ensure, Fault } from '../server/agent/guard.ts'
import { unpack, type Bundle } from '../server/execution/direct/artifact.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import type { Sql } from './db.ts'

const api = 'browser-only'
const modules = createRequire(import.meta.url)
const entry =
  "import {createRoot} from 'react-dom/client';import App from './client/App.tsx';import {createElement} from 'react';createRoot(document.getElementById('root')).render(createElement(App))"
/** Compile virtual files only. No user paths, plugins or configuration are loaded from disk. */
async function compile({ files, inputHash }: Candidate): Promise<Bundle> {
  const sources = new Map(files.map((f) => [f.path, f.source]))
  const react = sources.has('client/App.tsx')
  const profile = react ? 'react-ts-v1' : 'static-js-v1'
  ensure(inputHash === digest(JSON.stringify([profile, files])), 'BAD_RELEASE')
  const result = await build({
    stdin: { contents: react ? entry : "import './client/main.js'", sourcefile: 'bootstrap.js' },
    bundle: true,
    write: false,
    outfile: 'client.js',
    platform: 'browser',
    jsx: 'automatic',
    minify: true,
    tsconfigRaw: {},
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'virtual-files',
        setup(ctx) {
          ctx.onResolve({ filter: /.*/ }, (a) => {
            if (a.namespace === 'file' && a.importer !== '<stdin>') return
            ensure(a.kind === 'import-statement', 'IMPORT')
            if (
              react &&
              (a.path === 'react' ||
                a.path === 'react/jsx-runtime' ||
                (!a.namespace && a.path === 'react-dom/client'))
            )
              return { path: modules.resolve(a.path) }
            ensure(/^\.{1,2}\//.test(a.path), 'IMPORT')
            const path = posix.join(
              a.namespace === 'draft' ? posix.dirname(a.importer) : '',
              a.path,
            )
            ensure(sources.has(path), 'IMPORT')
            return { namespace: 'draft', path }
          })
          ctx.onLoad({ filter: /.*/, namespace: 'draft' }, ({ path }) => ({
            contents: sources.get(path)!,
            loader: posix.extname(path).slice(1) as Loader,
          }))
        },
      },
    ],
  })
  const js = result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? ''
  const css = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? ''
  ensure(!/<\/style/i.test(css), 'STYLE')
  const release = digest(JSON.stringify([inputHash, js, css, api]))
  return unpack({ inputHash, js, css, api, release }, { inputHash, release })
}

if (process.argv[2] === '--browser-compiler' && process.send) {
  process.once('message', (candidate: Candidate) => {
    void compile(candidate).then(
      (bundle) => process.send!(bundle, () => process.exit(0)),
      () => process.exit(1),
    )
  })
}

/** Bound compilation time and strip the service environment before launching the trusted compiler. */
export async function bundleFrontend(source: Candidate, signal: AbortSignal): Promise<Bundle> {
  ensure(!signal.aborted, 'CANCELLED')
  return new Promise((resolve, reject) => {
    const dev = import.meta.url.endsWith('.ts')
    const child = fork(new URL(import.meta.url), ['--browser-compiler'], {
      env: { GOMEMLIMIT: '120MiB', GOMAXPROCS: '1' },
      execArgv: ['--max-old-space-size=128', ...(dev ? ['--import', 'tsx'] : [])],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const abort = () => {
      child.kill('SIGKILL')
    }
    const timer = setTimeout(abort, 30000)
    signal.addEventListener('abort', abort, { once: true })
    let reply: Bundle | undefined
    child.once('message', (data: Bundle) => {
      reply = data
    })
    child.once('error', abort)
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (code !== 0 || !reply || signal.aborted) return reject(new Fault('BUILD_FAILED'))
      try {
        resolve(unpack(reply, { inputHash: source.inputHash, release: reply.release }))
      } catch (error) {
        reject(error)
      }
    })
    child.send(source, (err) => {
      if (err) abort()
    })
  })
}

/** Reopen an immutable artifact without compiling or executing it on the server. */
export async function frontendAsset(c: Sql, project: string, profile: string, source: Candidate) {
  const { files, inputHash } = source
  ensure(
    ['react-ts-v1', 'static-js-v1'].includes(profile) &&
      inputHash === digest(JSON.stringify([profile, files])),
    'BAD_RELEASE',
  )
  const row = (
    await c.query<{ bundle: unknown; release: string }>(
      'SELECT bundle,release FROM b34.artifacts WHERE project=$1 AND hash=$2',
      [project, inputHash],
    )
  ).rows[0]
  ensure(row, 'BAD_RELEASE')
  const bundle = unpack(row.bundle, { release: row.release, inputHash })
  ensure(bundle.api === api && !/<\/style/i.test(bundle.css), 'BAD_RELEASE')
  return {
    release: bundle.release,
    client: Buffer.from(bundle.js).toString('base64'),
    style: bundle.css,
    browserOnly: true,
  }
}
