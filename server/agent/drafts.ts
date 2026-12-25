import { ImportFault } from '../execution/import-issue.ts'
import { fork } from 'node:child_process'

import { fullStack, assertProfile, type Profile } from './profiles.ts'
import type { Candidate } from '../execution/candidate.ts'
import { digest, ensure, Fault, fields, identifier, sensitive } from './guard.ts'
import type { Inspection, Reply } from './draft-check.ts'

type FileInfo = Readonly<{ hash: string; bytes: number }>
type FileDelta = Readonly<{
  path: string
  kind: 'added' | 'deleted' | 'modified'
  before?: FileInfo
  after?: FileInfo
}>
type Snapshot = Readonly<Inspection & { ref: string }>
type Evidence = Readonly<{
  runId: string
  ref: string
  inputHash: string
  template: Profile
  policy: 'project-static-v1'
  ok: boolean
  diagnostics: Inspection['diagnostics']
  truncated: boolean
  skipped: readonly string[]
}>
const skipped = Object.freeze(['types', 'build', 'runtime', 'business'])
const info = (source: string) =>
  Object.freeze({ hash: digest(source), bytes: Buffer.byteLength(source) })
const sourceMap = (snapshot?: Pick<Candidate, 'files'>) =>
  new Map(snapshot?.files.map((f) => [f.path, f.source]))

/** Produce a stable metadata-only diff. Source is available separately through a scoped read. */
export function compareFiles(
  before: Candidate | undefined,
  after: Pick<Candidate, 'files'>,
): readonly FileDelta[] {
  const a = sourceMap(before),
    b = sourceMap(after)
  const paths = new Set([...a.keys(), ...b.keys()])
  const changes: FileDelta[] = []
  for (const path of [...paths].sort()) {
    const left = a.get(path),
      right = b.get(path)
    if (left === right) continue
    if (right === undefined) changes.push({ path, kind: 'deleted', before: info(left!) })
    else if (left === undefined) changes.push({ path, kind: 'added', after: info(right) })
    else changes.push({ path, kind: 'modified', before: info(left), after: info(right) })
  }
  return Object.freeze(changes.map((d) => Object.freeze(d)))
}

/** Bound the work before IPC. Full path and import checks apply to the final merged tree. */
function merge(base: Candidate | undefined, changes: unknown) {
  ensure(Array.isArray(changes) && changes.length > 0 && changes.length <= 64, 'INVALID_CHANGES')
  const files = sourceMap(base)
  const seen = new Set<string>()
  for (const change of changes) {
    fields(change, ['op', 'path', 'source'])
    const { op, path, source } = change
    ensure(typeof path === 'string' && path.length <= 160, 'INVALID_PATH')
    const key = path.toLowerCase()
    ensure(!seen.has(key), 'DUPLICATE_PATH')
    seen.add(key)
    if (op === 'delete') {
      ensure(source === null, 'INVALID_CHANGE')
      ensure(files.delete(path), 'MISSING_FILE')
    } else {
      ensure(op === 'put' && typeof source === 'string', 'INVALID_CHANGE')
      ensure(Buffer.byteLength(source) <= 65536, 'INVALID_SOURCE')
      files.set(path, source)
    }
  }
  return [...files].map(([path, source]) => ({ path, source }))
}

/** Validate in a disposable parser with a hard deadline. Only trusted parser code runs. */
async function validate(
  scope: string,
  profile: Profile,
  files: Candidate['files'],
  signal?: AbortSignal,
): Promise<Snapshot> {
  ensure(!signal?.aborted, 'CANCELLED')
  ensure(Array.isArray(files) && files.length > 0 && files.length <= 32, 'INVALID_FILES')
  let bytes = 0
  for (const f of files) {
    fields(f, ['path', 'source'])
    ensure(typeof f.path === 'string' && f.path.length <= 160, 'INVALID_PATH')
    ensure(!sensitive(f.path), 'CREDENTIAL')
    ensure(typeof f.source === 'string' && Buffer.byteLength(f.source) <= 65536, 'INVALID_SOURCE')
    bytes += Buffer.byteLength(f.source)
    ensure(bytes <= 262144, 'TOO_LARGE')
  }
  const dev = import.meta.url.endsWith('.ts')
  const entry = new URL(dev ? './draft-check.ts' : './draft-check.js', import.meta.url)
  const result = await new Promise<Inspection>((resolve, reject) => {
    const child = fork(entry, [], {
      env: {},
      execArgv: ['--max-old-space-size=160', ...(dev ? ['--import', 'tsx'] : [])],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    let reply: Reply | undefined, failure: Fault | undefined
    const stop = (code: string) => {
      failure ??= new Fault(code)
      child.kill('SIGKILL')
    }
    const cancel = () => stop('CANCELLED')
    // The shared Render CPU needs a longer cold start. Run cancellation still wins.
    const timer = setTimeout(() => stop('PARSER_TIMEOUT'), dev ? 8000 : 30000)
    signal?.addEventListener('abort', cancel, { once: true })
    child.once('error', () => stop('PARSER_FAILED'))
    child.once('message', (data: Reply) => {
      reply = data
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (failure) return reject(failure)
      if (status !== 0 || !reply) return reject(new Fault('PARSER_FAILED'))
      if (!reply.ok)
        return reject(reply.diagnostic ? new ImportFault(reply.diagnostic) : new Fault(reply.code))
      resolve(reply.inspection)
    })
    child.send({ profile, files }, (err) => {
      if (err) stop('PARSER_FAILED')
    })
  })
  // IPC serialization drops the freezes applied by candidate().
  for (const file of result.candidate.files) Object.freeze(file)
  Object.freeze(result.candidate.files)
  Object.freeze(result.candidate)
  for (const dependency of result.dependencies) Object.freeze(dependency)
  Object.freeze(result.dependencies)
  for (const item of result.diagnostics) Object.freeze(item)
  Object.freeze(result.diagnostics)
  return Object.freeze({ ...result, ref: digest(scope + ':' + result.candidate.inputHash) })
}

/** One run's private editing state. Persistent IDs and authorization belong to the project service. */
export class ProjectDraft {
  private current?: Snapshot
  private evidence?: Evidence
  private count = 0
  private constructor(
    private readonly runId: string,
    readonly profile: Profile,
    private readonly base?: Snapshot,
  ) {
    this.current = base
  }

  /** Revalidate a restored snapshot and issue a new run-local reference. */
  static async open(
    runId: string,
    base?: Candidate,
    signal?: AbortSignal,
    profile: Profile = fullStack,
  ): Promise<ProjectDraft> {
    assertProfile(profile)
    ensure(identifier(runId), 'INVALID_RUN')
    ensure(!signal?.aborted, 'CANCELLED')
    if (!base) return new ProjectDraft(runId, profile)
    const expected = base.inputHash
    const restored = await validate(runId + ':base', profile, base.files, signal)
    ensure(!signal?.aborted, 'CANCELLED')
    ensure(
      restored.candidate.inputHash === expected && !restored.diagnostics.length,
      'SNAPSHOT_CONFLICT',
    )
    return new ProjectDraft(runId, profile, restored)
  }

  get ref() {
    return this.current?.ref ?? null
  }
  get baseRef() {
    return this.base?.ref ?? null
  }
  get writes() {
    return this.count
  }
  get dependencies() {
    return this.current?.dependencies ?? []
  }

  /** Never serve superseded temporary revisions or references from another run. */
  read(ref: string): Candidate {
    if (this.base && ref === this.base.ref) return this.base.candidate
    ensure(this.current && ref === this.current.ref, 'STALE_REF', 409)
    return this.current.candidate
  }

  /** Validate all operations together and compare the base again after the asynchronous check. */
  async write(input: unknown, signal?: AbortSignal) {
    ensure(!signal?.aborted, 'CANCELLED')
    fields(input, ['baseRef', 'changes'])
    const previous = this.current
    ensure(input.baseRef === this.ref, 'STALE_REF', 409)
    const files = merge(previous?.candidate, input.changes)
    const changes = compareFiles(previous?.candidate, { files })
    const changed = changes.length > 0
    if (changed) {
      ensure(this.count < 2, 'WRITE_LIMIT')
      const next = await validate(this.runId + ':' + this.count, this.profile, files, signal)
      ensure(!signal?.aborted, 'CANCELLED')
      ensure(this.current === previous, 'STALE_REF', 409)
      this.count++
      this.current = next
      this.evidence = undefined
    }
    const current = this.current!
    return {
      ref: current.ref,
      inputHash: current.candidate.inputHash,
      changed,
      changes,
      diagnostics: current.diagnostics,
      truncated: current.truncated,
    }
  }

  /** Attest only the immutable snapshot parsed at write time. No type, build or runtime claim. */
  check(ref: string): Evidence {
    const current = this.current
    ensure(current && current.ref === ref, 'STALE_REF', 409)
    return (this.evidence ??= Object.freeze({
      runId: this.runId,
      ref,
      inputHash: current.candidate.inputHash,
      template: this.profile,
      policy: 'project-static-v1' as const,
      ok: !current.diagnostics.length,
      diagnostics: current.diagnostics,
      truncated: current.truncated,
      skipped,
    }))
  }

  /** Return an immutable draft for a later transaction. This never creates an adopted version. */
  finish(ref: string) {
    const current = this.current
    ensure(current && current.ref === ref, 'STALE_REF', 409)
    const baseHash = this.base?.candidate.inputHash ?? null
    ensure(baseHash !== current.candidate.inputHash, 'NO_CHANGES')
    const evidence = this.evidence
    ensure(
      evidence?.ok && evidence.ref === ref && evidence.inputHash === current.candidate.inputHash,
      'UNCHECKED',
    )
    return Object.freeze({
      profile: this.profile,
      baseHash,
      candidate: current.candidate,
      evidence,
      changes: compareFiles(this.base?.candidate, current.candidate),
    })
  }
}
