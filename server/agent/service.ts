import { randomUUID } from 'node:crypto'
import { Budget, type Limits } from './budget.ts'
import { baseSnapshot, type Input, type Options } from './context.ts'
import { digest, ensure, fields, identifier, record, text } from './guard.ts'
import type { Model } from './model.ts'
import { Run, type Task } from './runtime.ts'

export type AgentConfig = {
  mode?: 'replay'
  model: Model
  limits: Limits | 'user-controlled'
  context?: Options
  now?: () => number
  enabled?: () => boolean
  browserKey?: string
  interactive?: boolean
}
type Receipt = { task: Task; inputHash: string; consumed: boolean }
type Entry = { owner: string; fingerprint: string; run: Run; receipt: Receipt }
type Submission = {
  requestId: string
  debug?: boolean
  input: Input
  continuation?: Record<string, unknown>
  retryOf?: string
}

function parseSubmission(body: unknown): Submission {
  ensure(
    record(body) &&
      Object.keys(body).every((k) =>
        ['requestId', 'goal', 'base', 'continuation', 'retryOf', 'debug'].includes(k),
      ),
  )
  const { requestId, goal, base, continuation, retryOf, debug } = body
  ensure(debug === undefined || typeof debug === 'boolean')
  ensure(identifier(requestId) && text(goal) && (!continuation || !retryOf))
  ensure(continuation === undefined || record(continuation))
  ensure(retryOf === undefined || identifier(retryOf))
  return { requestId, input: { goal, base: baseSnapshot(base) }, continuation, retryOf, debug }
}

/** Session-scoped requests and one-shot replies. Per-process restart disables all prior sessions. */
export class AgentService {
  private readonly runs = new Map<string, Entry>()
  private readonly requests = new Map<string, Entry | null>()
  private readonly budget: Budget
  private readonly now: () => number
  private closed = false
  private readonly sweep: NodeJS.Timeout
  constructor(
    private readonly config: AgentConfig,
    private readonly valid: (owner: string) => boolean,
  ) {
    this.budget = new Budget(
      config.limits === 'user-controlled' ? config.limits : { ...config.limits },
    )
    this.now = config.now ?? Date.now
    this.sweep = setInterval(() => this.clean(), 30000)
    this.sweep.unref()
  }
  get enabled() {
    return !this.closed && !this.budget.paused && (this.config.enabled?.() ?? true)
  }
  /** Read the remaining allowance without reserving or contacting the model. */
  available(owner: string): number {
    return this.enabled ? this.budget.remaining(owner, this.now()) : 0
  }
  close() {
    this.closed = true
    clearInterval(this.sweep)
    for (const e of this.runs.values()) e.run.cancel()
    this.runs.clear()
    this.requests.clear()
  }
  private clean() {
    for (const [id, e] of this.runs) {
      if (
        !this.valid(e.owner) ||
        (e.run.endedAt !== undefined && this.now() - e.run.endedAt >= 600000)
      ) {
        e.run.cancel()
        this.runs.delete(id)
      }
    }
    for (const [key, e] of this.requests) {
      if (!this.valid(key.split(':')[0]!)) this.requests.delete(key)
      else if (e && !this.runs.has(e.run.id)) this.requests.set(key, null)
    }
  }
  private entry(owner: string, id: string) {
    const e = this.runs.get(id)
    ensure(e && e.owner === owner && this.valid(owner), 'NOT_FOUND', 404)
    return e
  }
  run(owner: string, id: string) {
    return this.entry(owner, id).run
  }
  lookup(owner: string, requestId: string) {
    const entry = this.requests.get(owner + ':' + requestId)
    ensure(entry && this.valid(owner), 'NOT_FOUND', 404)
    return { runId: entry.run.id }
  }
  cancel(owner: string, requestId: string) {
    ensure(identifier(requestId) && this.valid(owner))
    const key = owner + ':' + requestId
    const previous = this.requests.get(key)
    if (previous) previous.run.cancel()
    else {
      ensure(this.requests.has(key) || this.requests.size < 4096, 'CAPACITY', 429)
      this.requests.set(key, null)
    }
    return { received: true }
  }
  /** Register idempotency and consume the previous answer atomically before scheduling the first turn. */
  submit(owner: string, body: unknown) {
    this.clean()
    const parsed = parseSubmission(body)
    ensure(!parsed.debug || this.config.interactive === true, 'DEBUG_UNAVAILABLE', 403)
    const { requestId, input, continuation, retryOf } = parsed
    ensure(
      !input.base || this.config.mode === 'replay' || this.config.interactive,
      'EDIT_UNAVAILABLE',
      403,
    )
    const key = owner + ':' + requestId
    const fingerprint = digest(JSON.stringify(parsed))
    const existing = this.requests.get(key)
    if (existing !== undefined) {
      ensure(existing && existing.fingerprint === fingerprint, 'CONFLICT', 409)
      return { runId: existing.run.id, taskId: existing.run.task.id }
    }
    ensure(this.enabled && this.valid(owner), 'UNAVAILABLE', 503)
    ensure(this.requests.size < 4096, 'CAPACITY', 429)
    for (const e of this.runs.values()) if (e.owner === owner) ensure(!e.run.active(), 'BUSY', 409)
    const goalHash = digest(JSON.stringify(input))
    let task: Task = { id: randomUUID(), used: 0, goalHash }
    let previous: Receipt | undefined
    if (retryOf) {
      const old = this.entry(owner, retryOf)
      ensure(old.run.retryable && old.receipt.task.goalHash === goalHash, 'RETRY', 409)
      task.retryOf = old.run.task.id
    }
    if (continuation) {
      ensure(identifier(continuation.runId))
      const old = this.entry(owner, continuation.runId)
      const answer = old.run.answer
      previous = old.receipt
      task = previous.task
      ensure(
        answer &&
          answer.source === 'Agent' &&
          old.run.endedAt !== undefined &&
          this.now() - old.run.endedAt < 600000 &&
          !previous.consumed &&
          task.used < 8 &&
          task.goalHash === goalHash,
        'REPLY',
        409,
      )
      fields(continuation, ['runId', 'kind', 'answer', 'clarification', 'demo'])
      const { kind, answer: reply, clarification, demo } = continuation
      if (clarification !== null) {
        fields(clarification, ['question', 'answer'])
        ensure(text(clarification.question) && text(clarification.answer))
        input.clarification = { question: clarification.question, answer: clarification.answer }
      }
      if (demo !== null) {
        ensure(text(demo))
        input.demo = demo
      }
      ensure(previous.inputHash === digest(JSON.stringify(input)), 'REPLY', 409)
      if (kind === 'answer') {
        ensure(answer.outcome === 'clarify' && !input.clarification && text(reply), 'REPLY', 409)
        input.clarification = { question: answer.message, answer: reply }
      } else {
        ensure(kind === 'demo' && answer.canDemo && !input.demo && reply === null, 'REPLY', 409)
        input.demo = answer.message
      }
    }
    for (const entry of this.runs.values()) if (entry.owner === owner) entry.run.clearDebug()
    const run = new Run(task, owner, input, {
      debug: parsed.debug,
      model: this.config.model,
      context: this.config.context,
      interactive: this.config.interactive && this.config.limits === 'user-controlled',
      budget: this.budget,
      now: this.now,
      permitted: () => this.enabled && this.valid(owner),
    })
    const entry = {
      owner,
      run,
      fingerprint,
      receipt: { task, inputHash: digest(JSON.stringify(input)), consumed: false },
    }
    if (previous) previous.consumed = true
    this.requests.set(key, entry)
    this.runs.set(run.id, entry)
    queueMicrotask(() => void run.start())
    return { runId: run.id, taskId: task.id }
  }
}
