import type { Background } from './background.ts'
import type { Dynamic } from './dynamic.ts'
import { Run } from '../server/agent/runtime.ts'
import { Budget } from '../server/agent/budget.ts'
import type { AgentConfig } from '../server/agent/service.ts'
import { ensure } from '../server/agent/guard.ts'
import { ProjectStore } from './store.ts'

/** Durable receipts coordinate instances. The map only holds local cancellation handles. */
export class ProjectService {
  private readonly live = new Map<string, { run: Run; done: Promise<void> }>()
  private readonly budget?: Budget
  private closed = false
  private registering = 0
  constructor(
    readonly store: ProjectStore,
    private readonly config?: AgentConfig,
    readonly dynamic?: Dynamic,
    readonly background?: Background,
  ) {
    ensure(!store.unified || (background?.reviewer && !dynamic && !config), 'CONFIG')
    if (config) this.budget = new Budget(config.limits)
  }
  get mode() {
    if (this.background) return this.store.unified ? 'unified' : 'background'
    return this.dynamic
      ? 'dynamic'
      : !this.config
        ? 'off'
        : this.config.mode === 'replay'
          ? 'sample'
          : 'cloud'
  }
  get enabled() {
    return (
      !this.closed && !!this.config && !this.budget?.paused && (this.config.enabled?.() ?? true)
    )
  }

  /** Only the winner of the registration transaction gets a new Run to dispatch. */
  async submit(owner: string, body: unknown) {
    if (this.background) return this.background.submit(owner, body)
    let reserved = false
    try {
      const { receipt, run } = await this.store.accept(
        owner,
        body,
        (task, input, base) => {
          const config = this.config
          ensure(config && this.enabled, 'UNAVAILABLE', 503)
          ensure(this.live.size + this.registering < 8, 'BUSY', 429)
          this.registering++
          reserved = true
          const pending: Run = new Run(
            task,
            owner,
            input,
            {
              budget: this.budget!,
              context: config.context,
              now: Date.now,
              interactive: config.interactive,
              permitted: () => this.enabled,
              model: {
                model: config.model.model,
                send: async (payload, signal) => {
                  ensure(
                    (await this.store.permitted(owner, pending.id)) &&
                      !signal.aborted &&
                      this.enabled,
                    'REVOKED',
                  )
                  return this.dynamic
                    ? this.dynamic.model(pending.id, payload, signal)
                    : config.model.send(payload, signal)
                },
              },
            },
            {
              base,
              collections: this.dynamic?.collections,
              build: this.dynamic
                ? async (source, signal) =>
                    this.dynamic!.build(
                      pending.id,
                      source,
                      signal,
                      base?.candidate,
                      this.dynamic!.collections ? await this.store.registry(owner, pending.id) : {},
                    )
                : undefined,
            },
          )
          return pending
        },
        !!this.dynamic,
      )
      if (run) {
        const done = this.execute(owner, run).finally(() => this.live.delete(run.id))
        this.live.set(run.id, { run, done })
      }
      return receipt
    } finally {
      if (reserved) this.registering--
    }
  }

  /** Wait for terminal notification even when start returns after a single tool decision. */
  private async execute(owner: string, run: Run) {
    try {
      void run.start()
      await run.finished
      await this.store.complete(
        owner,
        run,
        this.mode === 'sample' ? 'sample' : 'cloud',
        this.dynamic ? { bundle: this.dynamic.take(run.id) } : undefined,
      )
    } catch {
      // A disconnected COMMIT may have succeeded. Never overwrite its terminal state.
      try {
        await this.store.stop(owner, run.id, 'interrupted')
      } catch {
        console.warn('Project result unavailable. Lease recovery pending.', run.id.slice(0, 8))
      }
    }
  }

  /** Revoke the database lease first. Local abort is only an optimization. */
  async cancel(owner: string, id: string) {
    const receipt = await this.store.stop(owner, id)
    if (receipt.state === 'cancelled') this.live.get(id)?.run.cancel()
    if (receipt.state === 'cancelled') this.background?.cancel(id)
    return receipt
  }
  /** Stop accepting work and settle all local runs without dispatching retries. */
  async close() {
    this.closed = true
    await this.background?.close()
    const pending = [...this.live.values()]
    for (const item of pending) item.run.cancel()
    await Promise.all(pending.map((item) => item.done))
  }
}
