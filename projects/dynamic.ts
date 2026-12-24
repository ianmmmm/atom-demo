import { randomUUID, timingSafeEqual } from 'node:crypto'
import { digest, ensure, record, Fault, strictJSON } from '../server/agent/guard.ts'
import type { AgentConfig } from '../server/agent/service.ts'
import { candidate, type Candidate } from '../server/execution/candidate.ts'
import { unpack, type Bundle } from '../server/execution/direct/artifact.ts'
import {
  contract,
  compatible,
  extend,
  type Contract,
  type Command,
} from '../server/execution/collection.ts'
import { managed, managedApi, verifyManaged, executeManaged } from './managed.ts'
import type { Runner } from './versions.ts'
import type { Sql } from './db.ts'

type Job = { kind: 'model'; body: string } | { kind: 'review'; source: Candidate }
type Pending = { id: string; job: Job; claimed: boolean; answer: (answer: string) => void }
type Transport = (
  path: string,
  payload: object,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>

/** Connect exclusively to the configured Render runner. Never forward cookies or provider headers. */
export function connect(host?: string, token?: string): Transport {
  ensure(host && /^[a-z0-9-]+\.onrender\.com$/.test(host) && token && token.length >= 32, 'CONFIG')
  return async (path, payload, signal) => {
    const response = await fetch('https://' + host + path, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    ensure(response.ok || response.status === 422, 'RUNNER', 503)
    const output = strictJSON(await response.text())
    ensure(record(output), 'RUNNER', 502)
    if (response.status === 422) ensure(typeof output.diagnostic === 'string', 'RUNNER', 502)
    return output
  }
}

/** The operator must claim a specific run. No web submission can itself spend provider credit. */
export class Dynamic {
  private pending = new Map<string, Pending>()
  private bundles = new Map<string, Bundle>()
  readonly config: AgentConfig = {
    interactive: true,
    limits: 'user-controlled',
    context: { budget: 65536 },
    model: {
      model: 'review-bridge',
      async send() {
        throw new Fault('MISSING_RUN')
      },
    },
  }
  constructor(
    private operatorDigest: string,
    private send: Transport,
    readonly collections = false,
  ) {
    ensure(/^[a-f0-9]{64}$/.test(operatorDigest), 'CONFIG')
  }
  /** Only the operator credential may retrieve or decide a review. */
  authenticate(header: string | undefined) {
    ensure(
      header?.startsWith('Bearer ') &&
        timingSafeEqual(Buffer.from(digest(header.slice(7))), Buffer.from(this.operatorDigest)),
      'DENIED',
      403,
    )
  }
  /** A job is single-delivery. Losing a reply never triggers another provider call. */
  exchange(header: string | undefined, body: unknown) {
    this.authenticate(header)
    ensure(record(body) && typeof body.run === 'string', 'REQUEST')
    const current = this.pending.get(body.run)
    if (body.id !== undefined) {
      ensure(
        current?.claimed && body.id === current.id && typeof body.answer === 'string',
        'STALE',
        409,
      )
      current.answer(body.answer)
      return { accepted: true }
    }
    if (!current || current.claimed) return { waiting: true }
    current.claimed = true
    return { id: current.id, ...current.job }
  }
  private wait(run: string, job: Job, signal: AbortSignal): Promise<string> {
    ensure(!signal.aborted && !this.pending.has(run), 'CANCELLED')
    return new Promise((resolve, reject) => {
      const done = () => {
        signal.removeEventListener('abort', abort)
        this.pending.delete(run)
      }
      const abort = () => {
        done()
        reject(new Fault('CANCELLED'))
      }
      this.pending.set(run, {
        id: randomUUID(),
        job,
        claimed: false,
        answer(value) {
          done()
          resolve(value)
        },
      })
      signal.addEventListener('abort', abort, { once: true })
    })
  }
  model(run: string, body: string, signal: AbortSignal) {
    return this.wait(run, { kind: 'model', body }, signal)
  }
  /** Only the operator can approve the exact canonical sources. Host errors are not model errors. */
  async build(
    run: string,
    source: Candidate,
    signal: AbortSignal,
    base?: Candidate,
    registry: unknown = {},
    authorize?: () => Promise<string | { ok: false; diagnostic: string }>,
  ) {
    this.bundles.delete(run)
    if (this.collections) {
      try {
        const spec = contract(source)
        if (base) compatible(contract(base), spec)
        extend(registry, spec)
      } catch (e) {
        if (!(e instanceof Fault)) throw e
        return { ok: false as const, diagnostic: 'SCHEMA_' + e.code }
      }
    }
    const approvedHash = authorize
      ? await authorize()
      : await this.wait(run, { kind: 'review', source }, signal)
    if (typeof approvedHash !== 'string') return approvedHash
    ensure(!signal.aborted && approvedHash === source.inputHash, 'NOT_APPROVED')
    const result = await this.send('/build', { files: source.files, approvedHash }, signal)
    if (typeof result.diagnostic === 'string') {
      ensure(
        /^(TYPECHECK [A-Za-z0-9_.():,/ -]{0,400}|BUNDLE|CONTRACT_(?:list|add|toggle)|EXAMPLE_[a-z][a-zA-Z0-9_]{0,31})$/.test(
          result.diagnostic,
        ),
        'RUNNER',
      )
      return { ok: false as const, diagnostic: result.diagnostic }
    }
    ensure(
      !signal.aborted && record(result.bundle) && typeof result.bundle.release === 'string',
      'BUILD',
    )
    const bundle = unpack(result.bundle, {
      inputHash: approvedHash,
      release: result.bundle.release,
    })
    ensure(!/<\/style/i.test(bundle.css), 'STYLE')
    this.bundles.set(run, bundle)
    return { ok: true as const }
  }
  take(run: string) {
    const bundle = this.bundles.get(run)
    this.bundles.delete(run)
    return bundle
  }
  /** Reopen a verified artifact by project and source, without re-running the model or compiler. */
  async resolve(
    c: Sql,
    project: string,
    source: Candidate,
  ): Promise<{
    runner: Runner<Command, import('../validation/m2/b2c/policy.ts').Sample | 'collection'>
    release: string
    spec?: Contract
    managed?: boolean
  }> {
    const inputHash = candidate(source.files).inputHash
    ensure(inputHash === source.inputHash, 'BAD_RELEASE')
    const row = (
      await c.query<{ bundle: unknown; release: string }>(
        'SELECT bundle,release FROM artifacts WHERE project=$1 AND hash=$2',
        [project, inputHash],
      )
    ).rows[0]
    ensure(row, 'MISSING_ARTIFACT', 409)
    const bundle = unpack(row.bundle, { inputHash, release: row.release })
    ensure(!/<\/style/i.test(bundle.css), 'STYLE')
    const { release } = bundle
    const spec = this.collections ? contract(source) : undefined
    const fixed = bundle.api === managedApi
    ensure(fixed === managed(source), 'BAD_RELEASE')
    if (fixed) {
      ensure(
        spec && source.files.filter((f) => f.path.startsWith('server/')).length === 1,
        'BAD_RELEASE',
      )
      verifyManaged(spec)
    }
    return {
      release,
      spec,
      managed: fixed,
      runner: {
        open: async () => ({
          client: Buffer.from(bundle.js).toString('base64'),
          style: bundle.css,
        }),
        execute: async (_, rows, action) => {
          if (fixed && spec) return executeManaged(spec, rows, action)
          const result = await this.send(
            '/execute',
            { bundle, inputHash, release, rows, action, ...(spec ? { spec } : {}) },
            AbortSignal.timeout(70000),
          )
          ensure(result.release === release && Array.isArray(result.rows), 'BAD_RELEASE', 502)
          return { rows: result.rows, value: result.value }
        },
      },
    }
  }
}

/** Save the verified release in the same transaction as its source snapshot. */
export async function persistBundle(
  c: Sql,
  project: string,
  hash: string,
  value: Bundle | undefined,
) {
  ensure(value, 'MISSING_ARTIFACT')
  const bundle = unpack(value, { inputHash: hash, release: value.release })
  await c.query(
    'INSERT INTO artifacts(project,hash,release,bundle) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [project, hash, bundle.release, JSON.stringify(bundle)],
  )
  const row = (
    await c.query('SELECT release FROM artifacts WHERE project=$1 AND hash=$2', [project, hash])
  ).rows[0]
  ensure(row?.release === bundle.release, 'RELEASE_CONFLICT')
}
