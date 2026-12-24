import { ensure, fields, identifier, record } from '../agent/guard.ts'
import { TEMPLATE, type Candidate } from './candidate.ts'

const stages = ['compile', 'runtime', 'mount', 'interaction'] as const
const binding = ['checkId', 'projectId', 'versionId', 'inputHash', 'template', 'deadline'] as const
type Stage = (typeof stages)[number]
export type Request = Readonly<{
  checkId: string
  projectId: string
  versionId: string
  inputHash: string
  template: typeof TEMPLATE
  deadline: number
}>
type Stop = 'timeout' | 'cancelled' | 'stale' | 'revoked' | 'platform_error'
type Outcome = Readonly<
  Request &
    (
      | { status: Stop }
      | { status: 'code_error'; stage: Stage }
      | { status: 'passed'; clientHash: string; serverHash: string; stages: typeof stages }
    )
>
type State = Outcome | Readonly<Request & { status: 'running' }>
export type Scope = Readonly<{ owner: string; projectId: string }>
type Resolve = (owner: string, projectId: string, versionId: string) => Candidate | undefined
export type Runner = (
  request: Request,
  candidate: Candidate,
  signal: AbortSignal,
) => Promise<unknown>
type Entry = { owner: string; state: State; done: Promise<Outcome>; stop: (reason: Stop) => void }
const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const matches = (r: Request, other: Record<string, unknown>) =>
  binding.every((k) => r[k] === other[k])

/** Decode only the trusted gateway's metadata. Source is resolved from the authorized catalog. */
function parse(input: unknown): Request {
  fields(input, [...binding])
  const { projectId, versionId, checkId, template, inputHash, deadline } = input
  ensure(
    identifier(projectId) &&
      identifier(versionId) &&
      identifier(checkId) &&
      template === TEMPLATE &&
      hash(inputHash) &&
      typeof deadline === 'number' &&
      Number.isSafeInteger(deadline),
  )
  return Object.freeze({ projectId, versionId, checkId, template, inputHash, deadline })
}

/** Accept evidence from the injected runner only. Reject partial or mismatched receipts. */
function receipt(r: Request, value: unknown): Outcome {
  if (record(value) && value.status === 'code_error') {
    fields(value, [...binding, 'status', 'stage'])
    const stage = stages.find((s) => s === value.stage)
    ensure(matches(r, value) && stage)
    return { ...r, status: 'code_error', stage }
  }
  fields(value, [...binding, 'status', 'clientHash', 'serverHash', 'stages'])
  const { clientHash, serverHash, stages: checked } = value
  ensure(
    matches(r, value) &&
      value.status === 'passed' &&
      hash(clientHash) &&
      hash(serverHash) &&
      Array.isArray(checked) &&
      checked.length === stages.length &&
      stages.every((s, i) => s === checked[i]),
  )
  return { ...r, status: 'passed', clientHash, serverHash, stages: Object.freeze(stages) }
}

/** Single-process registry for a bounded A1 validation batch. No external execution default. */
export class Checks {
  private readonly entries = new Map<string, Entry>()
  constructor(
    private readonly resolve: Resolve,
    private readonly runner: Runner,
    private readonly now = Date.now,
  ) {}

  private access(owner: string, r: Request): Candidate {
    const c = this.resolve(owner, r.projectId, r.versionId)
    ensure(c, 'NOT_FOUND', 404)
    return c
  }

  private lookup({ owner, projectId }: Scope, checkId: string): Entry {
    const e = this.entries.get(checkId)
    ensure(e && e.owner === owner && e.state.projectId === projectId, 'NOT_FOUND', 404)
    const current = this.access(owner, e.state)
    ensure(current.inputHash === e.state.inputHash, 'STALE', 409)
    return e
  }

  /** Recheck visibility even for terminal results. */
  read(scope: Scope, checkId: string): State {
    return this.lookup(scope, checkId).state
  }

  /** A cancellation is terminal even if the remote runner ignores its abort signal. */
  cancel(scope: Scope, checkId: string): void {
    this.lookup(scope, checkId).stop('cancelled')
  }

  /** Reserve the identifier synchronously before dispatch and never reuse it for another input. */
  submit({ owner, projectId }: Scope, input: unknown): Promise<Outcome> {
    const r = parse(input)
    ensure(identifier(owner) && projectId === r.projectId, 'NOT_FOUND', 404)
    const c = this.access(owner, r)
    const old = this.entries.get(r.checkId)
    ensure(!old || (old.owner === owner && old.state.projectId === projectId), 'NOT_FOUND', 404)
    ensure(!old || matches(r, old.state), 'CONFLICT', 409)
    ensure(c.inputHash === r.inputHash, 'STALE', 409)
    if (old) return old.done
    const ms = r.deadline - this.now()
    ensure(ms > 0 && ms <= 180000, 'DEADLINE')
    ensure(this.entries.size < 1024, 'CAPACITY', 429)
    const controller = new AbortController()
    let settle!: (o: Outcome) => void
    const done = new Promise<Outcome>((resolve) => {
      settle = resolve
    })
    const finish = (outcome: Outcome) => {
      if (entry.state.status !== 'running') return
      clearTimeout(timer)
      entry.state = Object.freeze(outcome)
      settle(entry.state)
      if (outcome.status !== 'passed' && outcome.status !== 'code_error') controller.abort()
    }
    const stop = (status: Stop) => finish({ ...r, status })
    const entry: Entry = { owner, state: Object.freeze({ ...r, status: 'running' }), done, stop }
    const timer = setTimeout(() => stop('timeout'), ms)
    this.entries.set(r.checkId, entry)
    const active = (): boolean => {
      if (entry.state.status !== 'running') return false
      if (this.now() >= r.deadline) stop('timeout')
      else {
        const current = this.resolve(owner, r.projectId, r.versionId)
        if (!current) stop('revoked')
        else if (current.inputHash !== r.inputHash) stop('stale')
      }
      return entry.state.status === 'running'
    }
    queueMicrotask(async () => {
      try {
        if (!active()) return
        const result = await this.runner(r, c, controller.signal)
        if (active()) finish(receipt(r, result))
      } catch {
        stop('platform_error')
      }
    })
    return done
  }
}
