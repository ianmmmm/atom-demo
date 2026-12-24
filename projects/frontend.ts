import { readFile } from 'node:fs/promises'
import { runWorker } from './isolated.ts'
import { managed, managedApi } from './managed.ts'
import { posix } from 'node:path'
import { createRequire } from 'node:module'
import { build, type Loader } from 'esbuild'
import { digest, ensure, record } from '../server/agent/guard.ts'
import { unpack, type Bundle } from '../server/execution/direct/artifact.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import type { Sql } from './db.ts'

const browserApi = 'browser-only'
const modules = createRequire(import.meta.url)
const entry =
  "import {createRoot} from 'react-dom/client';import App from './client/App.tsx';import {createElement} from 'react';createRoot(document.getElementById('root')).render(createElement(App))"
/** Compile virtual files only. No user paths, plugins or configuration are loaded from disk. */
async function compile(source: Candidate, collection: boolean): Promise<Bundle> {
  const { files, inputHash } = source
  const sources = new Map(
    files.filter((f) => !f.path.startsWith('server/')).map((f) => [f.path, f.source]),
  )
  const react = sources.has('client/App.tsx')
  const profile = react ? 'react-ts-v1' : 'static-js-v1'
  if (collection) {
    const { candidate } = await import('../server/execution/candidate.ts')
    ensure(react && managed(source) && candidate(files).inputHash === inputHash, 'BAD_RELEASE')
  } else ensure(inputHash === digest(JSON.stringify([profile, files])), 'BAD_RELEASE')
  const api = collection ? managedApi : browserApi
  const bootstrap = collection
    ? await readFile(new URL('../server/execution/direct/entry.tsx.in', import.meta.url), 'utf8')
    : react
      ? entry
      : "import './client/main.js'"
  const result = await build({
    stdin: { contents: bootstrap, loader: collection ? 'tsx' : 'js', sourcefile: 'bootstrap.js' },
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
  process.once('message', ({ source, collection }: { source: Candidate; collection: boolean }) => {
    void compile(source, collection).then(
      (bundle) => process.send!(bundle, (error: Error | null) => process.exit(error ? 1 : 0)),
      () => process.exit(1),
    )
  })
}

/** Bound compilation time and strip the service environment before launching the trusted compiler. */
export async function bundleFrontend(
  source: Candidate,
  signal: AbortSignal,
  collection = false,
): Promise<Bundle> {
  const reply = await runWorker('browser-compiler', { source, collection }, signal)
  ensure(record(reply) && typeof reply.release === 'string', 'BUILD_FAILED')
  const bundle = unpack(reply, { inputHash: source.inputHash, release: reply.release })
  ensure(bundle.api === (collection ? managedApi : browserApi), 'BAD_RELEASE')
  return bundle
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
      'SELECT bundle,release FROM artifacts WHERE project=$1 AND hash=$2',
      [project, inputHash],
    )
  ).rows[0]
  ensure(row, 'BAD_RELEASE')
  const bundle = unpack(row.bundle, { release: row.release, inputHash })
  ensure(bundle.api === browserApi && !/<\/style/i.test(bundle.css), 'BAD_RELEASE')
  return {
    release: bundle.release,
    client: Buffer.from(bundle.js).toString('base64'),
    style: bundle.css,
    browserOnly: true,
  }
}
