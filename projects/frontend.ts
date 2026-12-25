import { readFile } from 'node:fs/promises'
import { runWorker } from './isolated.ts'
import { BrowserPackages, dependencyErrors } from './browser-packages.ts'
import { dependencyFile } from '../server/agent/browser-dependencies.ts'
import { browserPackage } from '../server/execution/import-issue.ts'
import {
  ArchiveCache,
  makeLock,
  readLock,
  selectedVersions,
  type Archives,
  type NpmLock,
} from './npm-lock.ts'
import { managed, managedApi } from './managed.ts'
import { posix } from 'node:path'
import { createRequire } from 'node:module'
import { build, type Loader } from 'esbuild'
import { digest, ensure, Fault, record } from '../server/agent/guard.ts'
import { unpack, type Bundle } from '../server/execution/direct/artifact.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import type { Sql } from './db.ts'

const browserApi = 'browser-only'
const modules = createRequire(import.meta.url)
export class DependencyFault extends Fault {
  constructor(
    code: string,
    readonly packageName?: string,
  ) {
    super(code)
  }
}
const cache = new ArchiveCache()
type Compilation = { bundle: Bundle; resolved: Record<string, string>; lock?: NpmLock }
type BuildInput = { source: Candidate; collection: boolean; previous?: NpmLock; cached: Archives }
const entry =
  "import {createRoot} from 'react-dom/client';import App from './client/App.tsx';import {createElement} from 'react';createRoot(document.getElementById('root')).render(createElement(App))"
/** Compile virtual files only. No user paths, plugins or configuration are loaded from disk. */
async function compile({ source, collection, previous, cached }: BuildInput) {
  const { files, inputHash: sourceHash } = source
  const sources = new Map(
    files.filter((f) => !f.path.startsWith('server/')).map((f) => [f.path, f.source]),
  )
  const react = sources.has('client/App.tsx')
  const manifest = sources.get(dependencyFile)
  sources.delete(dependencyFile)
  const profile = react ? 'react-ts-v1' : 'static-js-v1'
  if (collection) {
    const { candidate } = await import('../server/execution/candidate.ts')
    ensure(react && managed(source) && candidate(files).inputHash === sourceHash, 'BAD_RELEASE')
  } else ensure(sourceHash === digest(JSON.stringify([profile, files])), 'BAD_RELEASE')
  const api = collection ? managedApi : browserApi
  const bootstrap = collection
    ? await readFile(new URL('../server/execution/direct/entry.tsx.in', import.meta.url), 'utf8')
    : react
      ? entry
      : "import './client/main.js'"
  const packages = collection
    ? undefined
    : new BrowserPackages(
        react,
        fetch,
        () => process.send?.('npm-start'),
        manifest,
        previous?.entries,
        cached,
      )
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
      ...(packages ? [packages.plugin()] : []),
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
  }).catch((error) => {
    if (packages?.failure) throw new DependencyFault(packages.failure, packages.failedPackage)
    throw error
  })
  const js = result.outputFiles.find((f) => f.path.endsWith('.js'))?.text ?? ''
  const css = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? ''
  ensure(!/<\/style/i.test(css), 'STYLE')
  const pins = await packages?.pins()
  const lock = pins?.length ? makeLock(sourceHash, pins) : undefined
  const inputHash = lock?.buildHash ?? sourceHash
  const release = digest(JSON.stringify([inputHash, js, css, api]))
  const bundle = unpack({ inputHash, js, css, api, release }, { inputHash, release })
  return { bundle, lock, fresh: packages?.fresh ?? new Map() }
}

if (process.argv[2] === '--browser-compiler' && process.send) {
  process.once('message', (input: BuildInput) => {
    void compile(input).then(
      (result) => process.send!(result, (error: Error | null) => process.exit(error ? 1 : 0)),
      (error) => {
        if (
          error instanceof DependencyFault &&
          dependencyErrors.some((code) => code === error.code)
        )
          process.send!(
            { failure: error.code, packageName: error.packageName },
            (err: Error | null) => process.exit(err ? 1 : 0),
          )
        else process.exit(1)
      },
    )
  })
}

/** Bound compilation time and strip the service environment before launching the trusted compiler. */
export async function checkFrontend(
  source: Candidate,
  signal: AbortSignal,
  collection = false,
  previous?: NpmLock,
): Promise<Compilation> {
  ensure(!collection || !previous, 'NPM_LOCK')
  const cached = cache.pick(previous?.entries ?? [])
  const reply = await runWorker(
    'browser-compiler',
    { source, collection, previous, cached } satisfies BuildInput,
    signal,
  )
  ensure(record(reply), 'BUILD_FAILED')
  if (!collection) {
    const failure = dependencyErrors.find((code) => code === reply.failure)
    if (failure)
      throw new DependencyFault(
        failure,
        typeof reply.packageName === 'string' && browserPackage(reply.packageName)
          ? reply.packageName
          : undefined,
      )
  }
  const { bundle: raw, fresh } = reply
  ensure(record(raw) && typeof raw.release === 'string' && fresh instanceof Map, 'BUILD_FAILED')
  const lock = readLock(source.inputHash, reply.lock)
  ensure(!collection || !lock, 'NPM_LOCK')
  const bundle = unpack(raw, {
    inputHash: lock?.buildHash ?? source.inputHash,
    release: raw.release,
  })
  ensure(bundle.api === (collection ? managedApi : browserApi), 'BAD_RELEASE')
  if (lock) cache.remember(lock.entries, fresh)
  return { bundle, lock, resolved: selectedVersions(lock?.entries ?? []) }
}

/** Keep dependency metadata outside the immutable preview artifact. */
export async function bundleFrontend(
  source: Candidate,
  signal: AbortSignal,
  collection = false,
): Promise<Bundle> {
  return (await checkFrontend(source, signal, collection)).bundle
}

/** Reopen an immutable artifact without compiling or executing it on the server. */
export async function frontendAsset(
  c: Sql,
  project: string,
  profile: string,
  source: Candidate,
  lock?: NpmLock,
) {
  const { files } = source
  const inputHash = lock?.buildHash ?? source.inputHash
  ensure(
    ['react-ts-v1', 'static-js-v1'].includes(profile) &&
      source.inputHash === digest(JSON.stringify([profile, files])),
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
