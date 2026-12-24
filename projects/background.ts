import { randomUUID } from 'node:crypto'
import { Budget } from '../server/agent/budget.ts'
import { digest, ensure } from '../server/agent/guard.ts'
import { Run } from '../server/agent/runtime.ts'
import type { AgentConfig } from '../server/agent/service.ts'
import type { Bundle } from '../server/execution/direct/artifact.ts'
import { bundleFrontend } from './frontend.ts'
import { ProjectStore, type Lease } from './store.ts'

/** Public pairing code. Only a valid HttpOnly session proves control of the browser. */
export const browserId = (owner: string) => digest('b34:browser:' + owner).slice(0, 32)

/** Single local worker, durable claims across service restarts and overlapping deploys. */
export class Background {
  private running?: Promise<void>
  private active?: Run
  private closed = false
  private timer?: NodeJS.Timeout
  constructor(
    private store: ProjectStore,
    private config?: AgentConfig,
    private allowedId?: string,
  ) {
    ensure(store.background, 'CONFIG')
  }
  allowed(owner: string) {
    return !this.closed && !!this.config && this.allowedId === browserId(owner)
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
            await c.query("UPDATE b34.jobs SET lease=NULL,phase='recover' WHERE run=$1", [job.run])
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
    let cursor = 0
    let bundle: Bundle | undefined
    const update = async (set: string, values: unknown[] = []) => {
      const ok = await this.store.withJob(job, async (c) => {
        await c.query(
          "UPDATE b34.jobs SET lease=clock_timestamp()+interval '60 seconds'" +
            set +
            ' WHERE run=$1',
          [id, ...values],
        )
        return true
      })
      ensure(ok, 'REVOKED')
    }
    const run = new Run(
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
            output: [call],
          })
          await update(',phase=$2,inflight=false,replies=replies||$3::jsonb', [
            call.name,
            JSON.stringify([{ input: digest(body), raw }]),
          ])
        },
      },
      {
        resumeId: id,
        base: saved.base,
        browserOnly: true,
        build: async (source, signal) => {
          await update(",phase='build'")
          try {
            bundle = await bundleFrontend(source, signal)
            return { ok: true }
          } catch {
            return {
              ok: false,
              diagnostic: 'BROWSER_BUILD_FAILED: verify entry, exports, CSS and relative imports.',
            }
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
      if (!this.closed) await this.store.complete(owner, run, 'cloud', { bundle, worker })
    } finally {
      clearInterval(pulse)
    }
  }
}
