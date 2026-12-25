import { createHash } from 'node:crypto'
import semver from 'semver'
import { digest, ensure, record, sensitive } from '../server/agent/guard.ts'
import { browserPackage, dependencyLimit } from '../server/execution/import-issue.ts'

export type Pin = Readonly<{
  name: string
  requested: string | null
  version: string
  integrity: string
}>
export type NpmLock = Readonly<{ format: 1; entries: readonly Pin[]; buildHash: string }>
export type Archives = Map<string, Buffer>
export const archiveLimit = 6 * 1024 * 1024

/** Bind the build identity to a deterministic package graph, independent of jsonb key ordering. */
export function makeLock(sourceHash: string, entries: readonly Pin[]): NpmLock {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const graph = sorted.map(({ name, requested, version, integrity }) => [
    name,
    requested,
    version,
    integrity,
  ])
  const buildHash = digest(JSON.stringify(['npm-v1', sourceHash, graph]))
  return { format: 1, entries: sorted, buildHash }
}

/** Recheck a stored or IPC-supplied lock before it can affect a fetch or artifact lookup. */
export function readLock(sourceHash: string, value: unknown): NpmLock | undefined {
  if (value === undefined) return
  ensure(
    record(value) &&
      value.format === 1 &&
      Array.isArray(value.entries) &&
      value.entries.length > 0 &&
      value.entries.length <= dependencyLimit,
    'NPM_LOCK',
  )
  const seen = new Set<string>()
  const entries: Pin[] = []
  for (const item of value.entries) {
    ensure(record(item), 'NPM_LOCK')
    const { name, requested, version, integrity } = item
    ensure(
      typeof name === 'string' &&
        browserPackage(name) &&
        !sensitive(name) &&
        !seen.has(name) &&
        typeof version === 'string' &&
        version.length <= 128 &&
        semver.valid(version) === version &&
        (requested === null ||
          (typeof requested === 'string' &&
            requested.length <= 96 &&
            semver.satisfies(version, requested))) &&
        typeof integrity === 'string' &&
        /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity),
      'NPM_LOCK',
    )
    seen.add(name)
    entries.push({ name, requested, version, integrity })
  }
  const lock = makeLock(sourceHash, entries)
  ensure(lock.buildHash === value.buildHash, 'NPM_LOCK')
  return lock
}

export function selectedVersions(entries: readonly Pin[]): Record<string, string> {
  return Object.fromEntries(entries.map((p) => [p.name, p.version]))
}

export function verified(bytes: Buffer, integrity: string): boolean {
  return (
    Buffer.isBuffer(bytes) &&
    bytes.length <= archiveLimit &&
    integrity === 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  )
}

/** Service-local LRU of verified public tarballs only. Snapshots remain usable after eviction. */
export class ArchiveCache {
  private readonly files: Archives = new Map()
  private size = 0
  constructor(
    private readonly capacity = 16 * 1024 * 1024,
    private readonly count = 64,
  ) {}

  /** Discard damaged entries. A miss can only fetch the same immutable archive. */
  pick(entries: readonly Pin[]): Archives {
    const selected: Archives = new Map()
    for (const pin of entries) {
      const bytes = this.files.get(pin.integrity)
      if (!bytes) continue
      this.files.delete(pin.integrity)
      if (!verified(bytes, pin.integrity)) {
        this.size -= bytes.length
        continue
      }
      this.files.set(pin.integrity, bytes)
      selected.set(pin.integrity, bytes)
    }
    return selected
  }

  /** Admit bytes only for the successful compilation's package identities. */
  remember(entries: readonly Pin[], fresh: Archives): void {
    for (const { integrity } of entries) {
      const bytes = fresh.get(integrity)
      if (!bytes || this.files.has(integrity) || bytes.length > this.capacity) continue
      ensure(verified(bytes, integrity), 'NPM_INTEGRITY')
      // An IPC buffer can be a slice of the entire reply. Keep only the archive alive.
      this.files.set(integrity, Buffer.from(bytes))
      this.size += bytes.length
      while (this.size > this.capacity || this.files.size > this.count) {
        const key = this.files.keys().next().value!
        this.size -= this.files.get(key)!.length
        this.files.delete(key)
      }
    }
  }
}
