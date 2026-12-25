import { archiveLimit, selectedVersions, verified, type Pin, type Archives } from './npm-lock.ts'
import { createRequire } from 'node:module'
import { posix } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import type { OnResolveArgs, OnResolveResult, Plugin } from 'esbuild'
import semver from 'semver'
import { Parser } from 'tar'
import { ensure, Fault, record, sensitive } from '../server/agent/guard.ts'
import { browserPackage, dependencyLimit } from '../server/execution/import-issue.ts'
import { declaredPackages } from '../server/agent/browser-dependencies.ts'

const MiB = 1024 * 1024
const registry = 'https://registry.npmjs.org/'
const tarballUrl = (name: string, version: string) =>
  registry + name + '/-/' + posix.basename(name) + '-' + version + '.tgz'
const modules = createRequire(import.meta.url)
type Manifest = Record<string, unknown>
type Package = {
  files: Map<string, string>
  manifest: Manifest
  version: string
  integrity: string
}
type Budget = { download: number; inflated: number; source: number; entries: number }
export const dependencyErrors = [
  'NPM_SOURCE',
  'NPM_LIMIT',
  'NPM_INTEGRITY',
  'NPM_ARCHIVE',
  'NPM_VERSION',
  'NPM_CONFLICT',
  'NPM_IMPORT',
  'NPM_ENTRY',
] as const

/** Read bounded response bodies only from constructed registry URLs, without redirects or cookies. */
async function download(
  url: string,
  limit: number,
  budget: Budget,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<Buffer> {
  const response = await request(url, {
    redirect: 'error',
    credentials: 'omit',
    signal,
    headers: {
      accept: url.endsWith('.tgz')
        ? 'application/octet-stream'
        : 'application/vnd.npm.install-v1+json, application/json',
    },
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Fault('NPM_SOURCE')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      budget.download -= value.length
      ensure(size <= limit && budget.download >= 0, 'NPM_LIMIT')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
  return Buffer.concat(chunks)
}

/** Keep only JS and JSON in memory. Never extract files, follow links or evaluate package scripts. */
async function archive(input: Buffer, budget: Budget): Promise<Map<string, string>> {
  const parser = new Parser({ strict: true, maxMetaEntrySize: 16384 })
  const seen = new Set<string>()
  const files = new Map<string, string>()
  let name = '',
    ended = false
  const body: Uint8Array[] = []
  const consume = () => {
    for (let event; (event = parser.next()); ) {
      if (event.type === 'end') {
        ended = true
        continue
      }
      if (event.type === 'entry') {
        const { path, type, ignore, size } = event.entry
        ensure(--budget.entries >= 0, 'NPM_LIMIT')
        ensure(
          !ignore &&
            type === 'File' &&
            path.startsWith('package/') &&
            path.length <= 300 &&
            !/[\\\x00-\x1f]/.test(path),
          'NPM_ARCHIVE',
        )
        const key = path.slice(8)
        ensure(
          !seen.has(key) &&
            key.split('/').every((part) => part && !['.', '..', 'node_modules'].includes(part)),
          'NPM_ARCHIVE',
        )
        seen.add(key)
        name = /\.(?:[cm]?js|json)$/.test(key) ? key : ''
        if (name) ensure(size <= 4 * MiB && (budget.source -= size) >= 0, 'NPM_LIMIT')
      } else if (event.type === 'body' && name) body.push(event.data)
      else if (event.type === 'entryEnd' && name) {
        files.set(name, Buffer.concat(body).toString('utf8'))
        body.length = 0
        name = ''
      }
    }
  }
  for await (const chunk of Readable.from([input]).pipe(createGunzip())) {
    ensure((budget.inflated -= chunk.length) >= 0, 'NPM_LIMIT')
    parser.push(chunk)
    consume()
  }
  parser.end()
  consume()
  ensure(ended && files.has('package.json'), 'NPM_ARCHIVE')
  return files
}

/** Select a browser entry without consulting host package resolution or accepting external paths. */
function entry(manifest: Manifest): string {
  let target = manifest.exports
  if (record(target) && Object.hasOwn(target, '.')) target = target['.']
  for (let i = 0; i < 5 && record(target); i++)
    target = target.browser ?? target.import ?? target.module ?? target.default ?? target.require
  if (manifest.exports === undefined)
    target =
      typeof manifest.browser === 'string'
        ? manifest.browser
        : (manifest.module ?? manifest.main ?? 'index.js')
  ensure(
    typeof target === 'string' && !target.startsWith('/') && !target.includes('..'),
    'NPM_ENTRY',
  )
  return target
}

/** A single compilation owns the dependency graph, memory counters and deadline. */
export class BrowserPackages {
  private readonly packages = new Map<string, Promise<Package>>()
  private readonly declared: ReadonlyMap<string, string>
  readonly fresh: Archives = new Map()
  private readonly sources = new Map<string, string>()
  private readonly budget: Budget = {
    download: 12 * MiB,
    inflated: 64 * MiB,
    source: 16 * MiB,
    entries: 10000,
  }
  private readonly signal = AbortSignal.timeout(22000)
  failure?: string
  failedPackage?: string
  constructor(
    private readonly react: boolean,
    private readonly request: typeof fetch = fetch,
    private readonly onStart?: () => void,
    manifest?: string,
    private readonly previous: readonly Pin[] = [],
    private readonly cached: Archives = new Map(),
  ) {
    this.declared = declaredPackages(manifest)
  }

  /** Only include reachable packages. Removed imports do not keep unused pins alive. */
  async pins(): Promise<Pin[]> {
    const entries: Pin[] = []
    for (const name of [...this.packages.keys()].sort()) {
      const { version, integrity } = await this.packages.get(name)!
      entries.push({ name, requested: this.declared.get(name) ?? null, version, integrity })
    }
    return entries
  }

  async versions(): Promise<Record<string, string>> {
    return selectedVersions(await this.pins())
  }

  /** Resolve public versions and verify both registry integrity and the manifest inside the tarball. */
  private async get(name: string, range?: string): Promise<Package> {
    ensure(browserPackage(name) && !sensitive(name), 'NPM_IMPORT')
    if (range !== undefined) ensure(range.length <= 96 && semver.validRange(range), 'NPM_VERSION')
    const requested = this.declared.get(name)
    if (requested && range !== undefined && semver.valid(requested))
      ensure(semver.satisfies(requested, range), 'NPM_CONFLICT')
    let pending = this.packages.get(name)
    if (!pending) {
      ensure(this.packages.size < dependencyLimit, 'NPM_LIMIT')
      if (!this.packages.size) this.onStart?.()
      const pin = this.previous.find((p) => p.name === name)
      const reuse =
        pin &&
        pin.requested === (requested ?? null) &&
        (range === undefined || semver.satisfies(pin.version, range))
      pending = this.load(name, requested ?? range, reuse ? pin : undefined)
      this.packages.set(name, pending)
    }
    const pkg = await pending
    ensure(range === undefined || semver.satisfies(pkg.version, range), 'NPM_CONFLICT')
    return pkg
  }

  /** Consult registry metadata only for a new dependency or a changed constraint. */
  private async select(name: string, range?: string) {
    const url = registry + name.replace('/', '%2f')
    const exact = range && semver.valid(range) === range
    const raw = await download(
      range === undefined ? url + '/latest' : exact ? url + '/' + range : url,
      3 * MiB,
      this.budget,
      this.request,
      this.signal,
    )
    let meta: unknown = JSON.parse(raw.toString('utf8'))
    if (range !== undefined && !exact) {
      ensure(record(meta) && record(meta.versions), 'NPM_VERSION')
      const selected = semver.maxSatisfying(Object.keys(meta.versions), range)
      ensure(selected, 'NPM_VERSION')
      meta = meta.versions[selected]
      ensure(record(meta) && meta.version === selected, 'NPM_VERSION')
    }
    ensure(
      record(meta) &&
        meta.name === name &&
        typeof meta.version === 'string' &&
        (!exact || meta.version === range) &&
        semver.valid(meta.version) === meta.version &&
        record(meta.dist),
      'NPM_VERSION',
    )
    const { version, dist } = meta
    ensure(dist.tarball === tarballUrl(name, version), 'NPM_SOURCE')
    ensure(
      typeof dist.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(dist.integrity),
      'NPM_INTEGRITY',
    )
    const previous = this.previous.find((p) => p.name === name && p.version === version)
    ensure(!previous || previous.integrity === dist.integrity, 'NPM_INTEGRITY')
    return { version, integrity: dist.integrity }
  }

  /** A locked miss fetches the original tarball directly, never the current latest version. */
  private async load(name: string, range?: string, pin?: Pin): Promise<Package> {
    const { version, integrity } = pin ?? (await this.select(name, range))
    let bytes = this.cached.get(integrity)
    if (bytes && verified(bytes, integrity)) {
      // A warm build must still fit within the cold rebuild budget.
      ensure((this.budget.download -= bytes.length) >= 0, 'NPM_LIMIT')
    } else {
      bytes = await download(
        tarballUrl(name, version),
        archiveLimit,
        this.budget,
        this.request,
        this.signal,
      )
      ensure(verified(bytes, integrity), 'NPM_INTEGRITY')
      this.fresh.set(integrity, bytes)
    }
    const files = await archive(bytes, this.budget).catch((error) => {
      throw error instanceof Fault ? error : new Fault('NPM_ARCHIVE')
    })
    const manifest: unknown = JSON.parse(files.get('package.json')!)
    ensure(
      record(manifest) && manifest.name === name && manifest.version === version,
      'NPM_INTEGRITY',
    )
    return { manifest, files, version, integrity }
  }

  /** Resolve a package file only in its own archive, never in the service's node_modules. */
  private async resolve(args: OnResolveArgs): Promise<OnResolveResult> {
    const fromPackage = args.namespace === 'npm'
    ensure(
      args.kind === 'import-statement' || (fromPackage && args.kind === 'require-call'),
      'NPM_IMPORT',
    )
    const spec = args.path
    let name = spec,
      path: string,
      pkg: Package
    if (fromPackage) {
      const [owner, importer] = args.importer.split(':')
      ensure(owner && importer, 'NPM_IMPORT')
      const parent = await this.get(owner)
      if (/^\.{1,2}\//.test(spec)) {
        name = owner
        pkg = parent
        path = posix.join(posix.dirname(importer), spec)
      } else {
        const reactModule = [
          'react',
          'react/jsx-runtime',
          'react/jsx-dev-runtime',
          'react-dom',
          'react-dom/client',
        ].includes(spec)
        const key = reactModule ? spec.split('/')[0]! : name
        const { dependencies, peerDependencies } = parent.manifest
        const range =
          (record(dependencies) && Object.hasOwn(dependencies, key)
            ? dependencies[key]
            : undefined) ??
          (record(peerDependencies) && Object.hasOwn(peerDependencies, key)
            ? peerDependencies[key]
            : undefined)
        ensure(typeof range === 'string' && range.length <= 96, 'NPM_IMPORT')
        if (reactModule) {
          ensure(
            this.react && semver.satisfies(modules(key + '/package.json').version, range),
            'NPM_VERSION',
          )
          return { path: modules.resolve(spec) }
        }
        pkg = await this.get(name, range)
        path = entry(pkg.manifest)
      }
    } else {
      ensure(args.importer.startsWith('client/'), 'NPM_IMPORT')
      pkg = await this.get(name)
      path = entry(pkg.manifest)
    }
    const base = path.replace(/^\.\//, '')
    const file = [base, base + '.js', base + '.mjs', base + '.cjs', base + '/index.js'].find((f) =>
      pkg.files.has(f),
    )
    ensure(file && !file.includes(':'), 'NPM_ENTRY')
    const id = name + ':' + file
    this.sources.set(id, pkg.files.get(file)!)
    return {
      namespace: 'npm',
      path: id,
      ...(pkg.manifest.sideEffects === false ? { sideEffects: false } : {}),
    }
  }

  /** Intercept package imports before the existing virtual project resolver. */
  plugin(): Plugin {
    return {
      name: 'browser-packages',
      setup: (ctx) => {
        const resolve = async (args: OnResolveArgs) => {
          try {
            return await this.resolve(args)
          } catch (error) {
            if (!this.failure) {
              this.failure = error instanceof Fault ? error.code : 'NPM_SOURCE'
              if (browserPackage(args.path) && !sensitive(args.path)) this.failedPackage = args.path
            }
            return { errors: [{ text: this.failure }] }
          }
        }
        ctx.onResolve({ namespace: 'draft', filter: /^[a-z0-9@]/ }, (args) => {
          if (args.path === 'react' || args.path === 'react/jsx-runtime') return
          return resolve(args)
        })
        ctx.onResolve({ namespace: 'npm', filter: /.*/ }, resolve)
        ctx.onLoad({ namespace: 'npm', filter: /.*/ }, ({ path }) => {
          const contents = this.sources.get(path)
          ensure(contents !== undefined, 'NPM_ENTRY')
          return { contents, loader: path.endsWith('.json') ? 'json' : 'js' }
        })
      },
    }
  }
}
