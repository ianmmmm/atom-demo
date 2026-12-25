import type { Dynamic } from './dynamic.ts'
import { decideReview, buildReviewed } from './review.ts'
import { randomUUID } from 'node:crypto'
import { Budget } from '../server/agent/budget.ts'
import { digest, ensure } from '../server/agent/guard.ts'
import { fullStack } from '../server/agent/profiles.ts'
import { Run } from '../server/agent/runtime.ts'
import type { AgentConfig } from '../server/agent/service.ts'
import type { Bundle } from '../server/execution/direct/artifact.ts'
import { managed } from './managed.ts'
import { buildManaged } from './managed-build.ts'
import { checkFrontend, DependencyFault } from './frontend.ts'
import { readLock, selectedVersions, type NpmLock } from './npm-lock.ts'
import { ProjectStore, type Lease } from './store.ts'

/** Public pairing code. Only a valid HttpOnly session proves control of the browser. */
export const browserId = (owner: string) => digest('b34:browser:' + owner).slice(0, 32)

/** Single local worker, durable claims across service restarts and overlapping deploys. */
export class Background {
  private running?: Promise<void>
  private active?: Run
  private closed = false
  private nextCleanup = 0
  private timer?: NodeJS.Timeout
  constructor(
    private store: ProjectStore,
    private config?: AgentConfig,
    private allowedId?: string,
    readonly reviewer?: Dynamic,
    private readonly publicGeneration = false,
  ) {
    ensure(!publicGeneration || (store.unified && !allowedId), 'CONFIG')
    ensure(store.background && (store.unified ? reviewer?.collections : !reviewer), 'CONFIG')
  }
  /** Public access grants generation only. All reads and writes still require the owning session. */
  allowed(owner: string): boolean {
    return (
      !this.closed &&
      !!this.config &&
      (this.publicGeneration || this.allowedId === browserId(owner))
    )
  }
  /** Only reviewed full-stack jobs use this endpoint. No browser session is sufficient. */
  async review(header: string | undefined, body: unknown) {
    ensure(this.reviewer, 'CONFIG')
    const result = await decideReview(
      this.store,
      this.reviewer,
      (owner) => this.allowed(owner),
      header,
      body,
    )
    if ('accepted' in result) this.wake()
    return result
  }
  async submit(owner: string, body: unknown) {
    ensure(this.allowed(owner), 'NOT_PAIRED', 403)
    const { receipt } = await this.store.accept(owner, body, () => ({ id: randomUUID() }))
    this.wake()
    return receipt
  }
  start() {
    if (this.timer || this.closed) return
    this.timer = setInterval(() => this.wake(), 4000)
    this.timer.unref()
    this.wake()
  }
  private wake() {
    if (!this.running && !this.closed)
      this.running = this.drain()
        .catch(() => console.warn('Background queue unavailable. Will check again.'))
        .finally(() => {
          this.running = undefined
        })
  }
  cancel(id: string) {
    if (id === this.active?.id) this.active.cancel()
  }
  async close() {
    this.closed = true
    clearInterval(this.timer)
    this.active?.cancel()
    await this.running
  }
  /** Never hold a database connection while waiting for the model or compiler. */
  async drain() {
    if (this.store.unified && !this.closed && Date.now() >= this.nextCleanup) {
      await this.store.clearExpired()
      this.nextCleanup = Date.now() + 60000
    }
    while (!this.closed) {
      const job = await this.store.claim()
      if (!job) return
      try {
        await this.execute(job)
      } catch {
        if (!this.closed) await this.store.stop(job.owner, job.run, 'interrupted', job.worker)
      } finally {
        this.active = undefined
        if (this.closed)
          await this.store.withJob(job, async (c) => {
            await c.query("UPDATE jobs SET lease=NULL,phase='recover' WHERE run=$1", [job.run])
          })
      }
    }
  }
  /** Replay validated tool decisions locally. Never reissue a request whose outcome is unknown. */
  private async execute(job: Lease) {
    const { owner, run: id, worker } = job
    const saved = await this.store.resume(job)
    const config = this.config
    ensure(saved && config && this.allowed(owner), 'INTERRUPTED')
    const auto = saved.target === 'auto'
    const full = saved.target === 'fullstack'
    let parked = false
    let cursor = 0
    let bundle: Bundle | undefined
    let npmLock: NpmLock | undefined
    const baseLock = saved.base?.evidence.npmLock
    const update = async (set: string, values: unknown[] = []) => {
      const ok = await this.store.withJob(job, async (c) => {
        await c.query(
          "UPDATE jobs SET lease=clock_timestamp()+interval '60 seconds'" + set + ' WHERE run=$1',
          [id, ...values],
        )
        return true
      })
      ensure(ok, 'REVOKED')
    }
    const run: Run = new Run(
      saved.task,
      owner,
      saved.input,
      {
        budget: new Budget(config.limits),
        now: Date.now,
        interactive: true,
        context: config.context,
        permitted: () => this.allowed(owner),
        model: {
          model: config.model.model,
          send: async (body, signal) => {
            const cached = saved.replies[cursor++]
            if (cached) {
              ensure(cached.input === digest(body), 'REPLAY_MISMATCH')
              return cached.raw
            }
            await update(",phase='model',turn=$2,inflight=true", [cursor])
            ensure(!signal.aborted && this.allowed(owner), 'REVOKED')
            return config.model.send(body, AbortSignal.any([signal, AbortSignal.timeout(180000)]))
          },
        },
        replayIssue: () => saved.replies[cursor - 1]?.issue,
        checkpoint: async (body, response, usage, call) => {
          if (cursor <= saved.replies.length) return
          const raw = JSON.stringify({
            id: response,
            model: config.model.model,
            status: 'completed',
            usage: {
              input_tokens: usage.input,
              output_tokens: usage.output,
              total_tokens: usage.total,
            },
            output: 'issue' in call ? [] : [call],
          })
          await update(',phase=$2,inflight=false,replies=replies||$3::jsonb', [
            'issue' in call ? 'correcting' : call.name,
            JSON.stringify([
              { input: digest(body), raw, ...('issue' in call ? { issue: call.issue } : {}) },
            ]),
          ])
        },
      },
      {
        resumeId: id,
        base: saved.base,
        baseVersions: baseLock ? selectedVersions(baseLock.entries) : undefined,
        auto,
        browserOnly: saved.target === 'browser',
        collections: full || auto,
        managedCollections: this.store.unified && (full || auto),
        onSelect: this.store.unified
          ? (profile) => this.store.selectRuntime(job, profile)
          : undefined,
        build: async (source, signal, profile) => {
          ensure(auto || full === (profile === fullStack), 'TARGET')
          if (profile === fullStack) {
            const reviewer = this.reviewer
            ensure(reviewer, 'CONFIG')
            if (managed(source)) {
              await update(",phase='managed'")
              const outcome = await buildManaged(
                source,
                saved.base?.candidate,
                await this.store.registry(owner, id),
                signal,
              )
              if (!outcome.ok) return { ...outcome, managed: true }
              bundle = outcome.bundle
              return { ok: true, managed: true }
            }
            const outcome = await buildReviewed(
              this.store,
              reviewer,
              job,
              cursor,
              source,
              saved.base?.candidate,
              signal,
              () => {
                parked = true
                run.suspendForReview()
              },
            )
            if (outcome.ok) bundle = reviewer.take(id)
            return outcome
          }
          await update(",phase='build'")
          const replay = readLock(source.inputHash, saved.replies[cursor - 1]?.npmLock)
          let checked: Awaited<ReturnType<typeof checkFrontend>>
          try {
            checked = await checkFrontend(source, signal, false, replay ?? npmLock ?? baseLock)
          } catch (error) {
            if (signal.aborted || replay) throw error
            if (error instanceof DependencyFault)
              return {
                ok: false,
                diagnostic:
                  [error.code, error.packageName].filter(Boolean).join(' ') +
                  ': check imports and package.json constraints. Repair and recheck without dropping user requirements.',
              }
            return {
              ok: false,
              diagnostic: 'BROWSER_BUILD_FAILED: verify entry, exports, CSS and relative imports.',
            }
          }
          ensure(!replay || checked.lock?.buildHash === replay.buildHash, 'NPM_LOCK')
          if (checked.lock && !replay) {
            // A resumed check must use exactly the versions already reported to the model.
            await update(",replies=jsonb_set(replies,ARRAY[$2::text,'npmLock'],$3::jsonb)", [
              String(cursor - 1),
              JSON.stringify(checked.lock),
            ])
          }
          npmLock = checked.lock
          bundle = checked.bundle
          return {
            ok: true,
            ...(Object.keys(checked.resolved).length ? { resolved: checked.resolved } : {}),
          }
        },
      },
    )
    this.active = run
    const pulse = setInterval(() => {
      void update('').catch(() => run.cancel())
    }, 15000)
    try {
      void run.start()
      await run.finished
      if (!this.closed && !parked)
        await this.store.complete(owner, run, 'cloud', { bundle, worker, npmLock })
    } finally {
      clearInterval(pulse)
    }
  }
}
