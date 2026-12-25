import { randomUUID } from 'node:crypto'
import { ImportFault, type ImportIssue } from '../execution/import-issue.ts'
import { debugInput, debugOutput, type DebugTurn } from './debug.ts'
import { SHELL_VERSION } from '../../shared/contracts.ts'
import { buildRequest, maxOutput, type Input, type Options } from './context.ts'
import { decode, envelope, responseShape, type Model, type Call, type Usage } from './model.ts'
import { digest, ensure, Fault, fields, text } from './guard.ts'
import { PolicyFault, Toolbox, type Evidence, type End } from './tools.ts'
import { ProjectTools, type ProjectOptions, type ProjectResult } from './project-tools.ts'
import type { Budget } from './budget.ts'

type Phase = 'ready' | 'deciding' | 'executing' | 'probing' | 'ended'
type Outcome =
  | End
  | {
      reason:
        | 'draft_requested'
        | 'failed'
        | 'denied'
        | 'expired'
        | 'suspended'
        | 'cancelled'
        | 'exhausted'
        | 'no_progress'
      detail?: string
    }
type Event = {
  seq: number
  turn: number
  phase: Phase
  elapsedMs: number
  tool?: string
  failureCode?: string
  importIssue?: ImportIssue
  repairRequested?: boolean
  shape?: ReturnType<typeof responseShape>
  issue?: string
  correction?: boolean
  usage?: Usage
  [key: string]: unknown
}
type Pending = { evidence: Evidence; keyHash?: string; code: string; call: Call; items: unknown[] }
type Receipt = { keyHash: string; fingerprint: string }
export type Task = { id: string; used: number; goalHash: string; retryOf?: string }
export type Engine = {
  model: Model
  budget: Budget
  now: () => number
  permitted: () => boolean
  context?: Options
  interactive?: boolean
  debug?: boolean
  checkpoint?: (
    body: string,
    id: string,
    usage: Usage,
    call: Call | { issue: string },
  ) => Promise<void>
  replayIssue?: () => string | undefined
}
export const policy = 'local-v1'
const diagnostics = [
  'ok',
  'START_TYPE_ERROR',
  'START_REFERENCE_ERROR',
  'START_SYNTAX_ERROR',
  'START_ERROR',
  'EMPTY_ROOT',
  'SHELL_ERROR',
  'STORAGE_ERROR',
]
const remainingTime = {
  ready: 180000,
  deciding: 60000,
  executing: 180000,
  probing: 30000,
  ended: 0,
}
const corrections = new Map([
  [
    'OUTPUT_LIMIT',
    '上次输出达到上限，未执行。请精简实现，保留用户要求，重新提交一个完整工具调用，不要续写片段。',
  ],
  ['NO_CALL', '上次未返回工具调用。请只提交一个完整的原生工具调用。'],
  ['MULTIPLE_CALLS', '上次返回多个调用，均未执行。请根据当前状态只提交下一步的一个工具调用。'],
])

/** Serial event loop. Only a validated tool result can resume the next model decision. */
export class Run {
  readonly id: string
  readonly started: number
  readonly maxTurns: number
  private input?: Input
  private tools?: Toolbox
  private project?: ProjectTools
  private snapshot?: ProjectResult
  /** Internal handoff only. Status and browser probe APIs never contain project sources. */
  get projectDraft(): ProjectResult | undefined {
    return this.snapshot
  }
  private resolveCompletion!: () => void
  /** Resolves on any terminal path, including cancellation during an in-flight send. */
  readonly finished = new Promise<void>((resolve) => {
    this.resolveCompletion = resolve
  })
  private phase: Phase = 'ready'
  private turns = 0
  private deadline: number
  private readonly reviewedBuild: boolean
  private timer?: NodeJS.Timeout
  private controller?: AbortController
  private settleCharge?: ReturnType<Budget['reserve']>
  private consecutive = 0
  private corrected = false
  private correction?: { issue: string; instruction: string; diagnostic?: ImportIssue }
  private retriedImport = false
  private history: unknown[] = []
  private seen = new Set<string>()
  private responses = new Set<string>()
  private usage = { input: 0, output: 0, total: 0, unknown: false }
  private events: Event[] = []
  private trace?: DebugTurn[]
  private blocked?: DebugTurn['policy']
  private outcome?: Outcome
  private pending?: Pending
  private receipts = new Map<string, Receipt>()
  endedAt?: number
  constructor(
    readonly task: Task,
    private readonly owner: string,
    input: Input,
    private readonly engine: Engine,
    project?: ProjectOptions,
  ) {
    this.id = project?.resumeId ?? randomUUID()
    this.input = project ? structuredClone(input) : input
    if (engine.debug) this.trace = []
    if (project) this.project = new ProjectTools(this.id, this.input, project)
    else this.tools = new Toolbox(!input.clarification, !!input.demo)
    this.started = engine.now()
    this.reviewedBuild = !!project?.build
    this.deadline = this.started + (this.reviewedBuild ? 900000 : 180000)
    this.maxTurns = Math.min(this.reviewedBuild ? 8 : 6, 8 - task.used)
  }
  get ended() {
    return this.phase === 'ended'
  }
  get retryable() {
    return (
      this.ended &&
      this.outcome?.reason !== 'suspended' &&
      this.outcome?.reason !== 'draft_requested' &&
      this.outcome?.reason !== 'delivery_requested' &&
      this.outcome?.reason !== 'answered'
    )
  }
  get answer() {
    return this.outcome?.reason === 'answered' ? this.outcome.answer : undefined
  }
  private log(extra: Record<string, unknown> = {}) {
    this.events.push({
      seq: this.events.length + 1,
      turn: this.turns,
      phase: this.phase,
      elapsedMs: this.engine.now() - this.started,
      ...extra,
    })
  }
  private enter(phase: Phase) {
    clearTimeout(this.timer)
    this.phase = phase
    this.deadline = this.reviewedBuild
      ? this.started + 900000
      : Math.min(this.started + 180000, this.engine.now() + remainingTime[phase])
    if (phase !== 'ended') {
      this.timer = setTimeout(
        () => this.end({ reason: 'expired' }),
        Math.max(0, this.deadline - this.engine.now()),
      )
      this.timer.unref()
    }
  }
  /** Check absolute deadlines on every incoming event, even if the timeout callback is delayed. */
  active(): boolean {
    if (!this.ended) {
      if (this.engine.now() >= this.deadline) this.end({ reason: 'expired' })
      else if (!this.engine.permitted()) this.end({ reason: 'denied', detail: 'REVOKED' })
    }
    return !this.ended
  }
  private end(outcome: Outcome) {
    if (this.ended) return
    this.enter('ended')
    this.endedAt = this.engine.now()
    this.outcome = outcome
    if (this.settleCharge) {
      this.settleCharge()
      this.usage.unknown = true
      this.settleCharge = undefined
    }
    this.controller?.abort()
    this.controller = undefined
    this.pending = undefined
    this.history = []
    this.input = undefined
    this.tools = undefined
    this.project = undefined
    this.log({ reason: outcome.reason })
    this.resolveCompletion()
    if (
      this.engine.interactive &&
      outcome.reason !== 'suspended' &&
      (this.corrected ||
        outcome.reason === 'failed' ||
        outcome.reason === 'denied' ||
        outcome.reason === 'expired')
    ) {
      const events = this.events
        .filter((e) => e.shape || e.issue || e.tool)
        .map(
          ({
            turn,
            elapsedMs,
            shape,
            issue,
            correction,
            tool,
            usage,
            failureCode,
            importIssue,
          }) => ({
            turn,
            elapsedMs,
            shape,
            issue,
            correction,
            tool,
            failureCode,
            importRule: importIssue?.kind,
            usage,
          }),
        )
      console.warn(
        'Atom · Run',
        JSON.stringify({
          run: this.id.slice(0, 8),
          reason: outcome.reason,
          detail: outcome.detail,
          policy: this.blocked,
          elapsedMs: this.endedAt - this.started,
          events,
        }),
      )
    }
  }
  /** Relinquish this in-memory execution after its queued review has committed. */
  suspendForReview() {
    ensure(this.engine.checkpoint && this.project && this.phase === 'executing', 'NOT_EXECUTING')
    this.end({ reason: 'suspended' })
  }
  cancel() {
    if (this.active()) this.end({ reason: 'cancelled' })
  }
  /** Only the owning session may request a separate, temporary trace. */
  debugTurns() {
    const ttl = 600000 - (this.endedAt === undefined ? 0 : this.engine.now() - this.endedAt)
    ensure(this.trace && ttl > 0, 'NOT_FOUND', 404)
    return { turns: this.trace, ttl }
  }
  clearDebug() {
    this.trace = undefined
  }
  status() {
    this.active()
    return {
      runId: this.id,
      taskId: this.task.id,
      retryOf: this.task.retryOf,
      phase: this.phase,
      turns: this.turns,
      maxTurns: this.maxTurns,
      taskRemaining: 8 - this.task.used,
      model: this.engine.model.model,
      usage: this.usage,
      events: this.events,
      probeId: this.pending?.evidence.probeId,
      claimed: !!this.pending?.keyHash,
      policy: this.blocked,
      ...this.outcome,
    }
  }
  /** Both format correction and import repair consume a turn. Never retry transport errors. */
  async start(): Promise<void> {
    if (this.phase !== 'ready' || !this.active()) return
    let pendingTool: string | undefined
    let canRewrite = false
    let canCorrectFinish = false
    try {
      const project = this.project
      if (project && this.turns === 0) {
        this.enter('executing')
        this.controller = new AbortController()
        const blocked = await project.initialize(this.controller.signal)
        if (!this.active()) return
        this.controller = undefined
        if (blocked) return this.end(blocked)
      }
      const left = Math.min(
        this.maxTurns - this.turns,
        this.engine.budget.remaining(this.owner, this.engine.now(), this.reviewedBuild),
      )
      if (left <= 0) return this.end({ reason: 'exhausted' })
      const state = project?.state(left) ?? this.tools!.state(left)
      if (this.correction?.issue === 'FINISH') state.finishOnly = true
      const outputLimit = this.engine.interactive && !state.finishOnly ? 16384 : maxOutput
      const { body, cost, removed } = buildRequest(
        this.engine.model.model,
        this.input!,
        this.correction ? { ...state, correction: this.correction } : state,
        this.history,
        this.engine.context,
        outputLimit,
        project?.protocol,
      )
      this.correction = undefined
      if (!this.active()) return
      this.settleCharge = this.engine.budget.reserve(this.owner, this.engine.now())
      this.turns++
      this.task.used++
      this.enter('deciding')
      this.log({ estimatedInput: cost, removed: removed.length })
      this.controller = new AbortController()
      const trace: DebugTurn | undefined = this.trace
        ? { turn: this.turns, input: debugInput(body) }
        : undefined
      if (trace) this.trace?.push(trace)
      const raw = await this.engine.model.send(body, this.controller.signal)
      if (!this.active()) return
      this.controller = undefined
      const { data, usage, id } = envelope(raw, this.engine.model.model)
      if (trace) trace.output = debugOutput(data)
      this.settleCharge(usage)
      this.settleCharge = undefined
      for (const k of ['input', 'output', 'total'] as const) this.usage[k] += usage[k]
      this.log({ responseId: digest(id), usage, shape: responseShape(data), outputLimit })
      if (this.engine.budget.paused) return this.end({ reason: 'exhausted', detail: 'USAGE_LIMIT' })
      ensure(!this.responses.has(id), 'REPLAY')
      this.responses.add(id)
      let decoded: ReturnType<typeof decode>
      try {
        const priorIssue = this.engine.replayIssue?.()
        if (priorIssue) throw new Fault(priorIssue)
        decoded = decode(data, this.seen, project?.protocol)
      } catch (error) {
        if (!(error instanceof Fault) || !this.active()) throw error
        const issue = error.code
        const instruction = corrections.get(issue)
        const required = state.minKeep ?? state.minReplace
        const allowed =
          this.engine.interactive && !this.corrected && required !== null && left - 1 >= required
        this.log({ issue, correction: !!(instruction && allowed) })
        if (!instruction || !allowed) throw error
        if (this.engine.checkpoint) {
          await this.engine.checkpoint(body, id, usage, { issue })
          if (!this.active()) return
        }
        this.corrected = true
        this.correction = { issue, instruction }
        this.enter('ready')
        queueMicrotask(() => void this.start())
        return
      }
      const { call } = decoded
      const items = this.engine.checkpoint ? [call] : decoded.items
      if (this.engine.checkpoint) {
        project?.protocol.parseToolCall(call, state.finishOnly)
        await this.engine.checkpoint(body, id, usage, call)
        if (!this.active()) return
      }
      this.seen.add(call.call_id)
      if (!this.active()) return
      this.enter('executing')
      if (project) {
        this.controller = new AbortController()
        pendingTool = call.name
        canRewrite = left >= 4 && state.writesLeft > 0
        canCorrectFinish =
          left > 1 && state.minKeep === 1 && !!this.engine.interactive && !this.corrected
      }
      const effect = project
        ? await project.dispatch(call, state.finishOnly, this.controller!.signal)
        : this.tools!.dispatch(call, state.finishOnly)
      if (!this.active()) return
      this.controller = undefined
      pendingTool = undefined
      this.log({
        tool: call.name,
        call: digest(call.call_id),
        effect: effect.kind,
        ...(project ? { profile: project.profile } : {}),
      })
      if (effect.kind === 'draft') {
        this.snapshot = effect.snapshot
        return this.end({ reason: 'draft_requested' })
      }
      if (effect.kind === 'end') return this.end(effect.end)
      if (effect.kind === 'probe') {
        const { ref, hash, code } = effect.draft
        const evidence = {
          ref,
          hash,
          instanceId: randomUUID(),
          probeId: randomUUID(),
          shell: SHELL_VERSION,
          policy,
        }
        this.pending = { evidence, code, call, items }
        this.enter('probing')
        this.log({ check: 'startup', hash })
        return
      }
      this.settle(call, items, effect.value, effect.repeated)
    } catch (error) {
      if (!this.active()) return
      const detail = error instanceof Fault ? error.code : 'UNKNOWN'
      // A checked revision can request a single corrected finish, never another write or build.
      if (pendingTool === 'finish' && detail === 'FINISH' && canCorrectFinish) {
        this.log({ tool: pendingTool, failureCode: detail, issue: detail, correction: true })
        this.controller = undefined
        this.corrected = true
        this.correction = {
          issue: detail,
          instruction:
            '结束参数不符合契约。只能调用 finish。若当前稿已满足目标，原样使用 draftArgs，否则用 stopped 结束。',
        }
        this.enter('ready')
        queueMicrotask(() => void this.start())
        return
      }
      const importIssue = error instanceof ImportFault ? error.diagnostic : undefined
      const repairRequested =
        pendingTool === 'write_files' &&
        canRewrite &&
        !this.retriedImport &&
        !!importIssue &&
        importIssue.kind !== 'FORBIDDEN_IMPORT'
      if (pendingTool)
        this.log({ tool: pendingTool, failureCode: detail, importIssue, repairRequested })
      if (repairRequested) {
        // No mutation occurred. Return only bounded diagnostics, never replay the rejected source as context.
        this.retriedImport = true
        this.controller = undefined
        this.correction = {
          issue: detail,
          diagnostic: importIssue,
          instruction:
            importIssue.kind === 'MISSING_ENTRY'
              ? '上次 write_files 缺少必需入口，整批未写入。请按 diagnostic.path 的大小写和路径，一次提交入口、所有本地依赖及其他变更，再检查并交付。'
              : '上次 write_files 整批被拒绝，ref 未变化。按诊断重新提交完整变更。移除不支持的依赖或 CSS 资源，使用当前环境内的实现。本地引用须包含扩展名并指向已提交文件。保留用户目标，随后重新检查再交付。',
        }
        this.enter('ready')
        queueMicrotask(() => void this.start())
        return
      }
      if (error instanceof PolicyFault) {
        this.blocked = { rule: error.rule, line: error.line, column: error.column }
        const last = this.trace?.at(-1)
        if (last) last.policy = this.blocked
      }
      const reason =
        detail === 'BUDGET'
          ? 'exhausted'
          : [
                'POLICY',
                'PROFILE_REQUIRED',
                'PROFILE_LOCKED',
                'STACK_CONFLICT',
                'IMPORT_DENIED',
                'INVALID_PATH',
                'CREDENTIAL',
                'WRITE_LIMIT',
                'DENIED',
                'STALE_REF',
                'REPLAY',
                'FINISH',
                'INVALID_ARGUMENTS',
              ].includes(detail)
            ? 'denied'
            : 'failed'
      this.end({ reason, detail })
    }
  }
  private settle(call: Call, items: unknown[], value: Record<string, unknown>, repeated = false) {
    this.history.push(...items, {
      type: 'function_call_output',
      call_id: call.call_id,
      output: JSON.stringify(value),
    })
    this.consecutive = repeated ? this.consecutive + 1 : 0
    this.log({ repeated, diagnostic: value.diagnostic, checked: value.checked, ok: value.ok })
    if (this.consecutive >= 2) return this.end({ reason: 'no_progress' })
    this.enter('ready')
    queueMicrotask(() => void this.start())
  }
  /** The first page binds a random in-memory key; only identical retries can retrieve its code. */
  claim(probeId: string, body: unknown) {
    fields(body, ['claimKey'])
    ensure(text(body.claimKey, 128) && /^[A-Za-z0-9_-]{32,128}$/.test(body.claimKey), 'CLAIM')
    const p = this.pending
    ensure(this.active() && p && p.evidence.probeId === probeId, 'PROBE', 409)
    const keyHash = digest(body.claimKey)
    ensure(!p.keyHash || p.keyHash === keyHash, 'CLAIMED', 409)
    p.keyHash = keyHash
    return { ...p.evidence, code: p.code }
  }
  /** Require the exact pending instance and one bounded diagnostic. Duplicates return the same receipt. */
  observe(body: unknown) {
    fields(body, ['probeId', 'claimKey', 'instanceId', 'hash', 'ref', 'result'])
    const { probeId, claimKey, instanceId, hash, ref, result } = body
    ensure(
      text(probeId, 128) && text(claimKey, 128) && text(result, 64) && diagnostics.includes(result),
      'REPORT',
    )
    const keyHash = digest(claimKey)
    const fingerprint = digest(JSON.stringify([instanceId, hash, ref, result]))
    const prior = this.receipts.get(probeId)
    if (prior) {
      ensure(prior.keyHash === keyHash && prior.fingerprint === fingerprint, 'CONFLICT', 409)
      return { probeId, received: true }
    }
    const p = this.pending
    ensure(
      this.active() &&
        p &&
        p.keyHash === keyHash &&
        p.evidence.probeId === probeId &&
        p.evidence.ref === ref &&
        p.evidence.instanceId === instanceId &&
        p.evidence.hash === hash,
      'PROBE',
      409,
    )
    this.receipts.set(probeId, { keyHash, fingerprint })
    this.pending = undefined
    if (result === 'SHELL_ERROR' || result === 'STORAGE_ERROR')
      this.end({ reason: 'failed', detail: result })
    else this.settle(p.call, p.items, this.tools!.settle(p.evidence, result))
    return { probeId, received: true }
  }
}
