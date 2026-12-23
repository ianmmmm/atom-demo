import type { Sample } from '../shared/contracts.ts'
import { SHELL_VERSION } from '../shared/contracts.ts'
import { sampleEdit, sourceOf, exactVariant, sampleRequirements } from '../shared/edits.ts'
import {
  ClientRun,
  matches,
  runFailure,
  replay,
  interactive,
  type Claim,
  type RunStatus,
  type Submission,
} from './runs.ts'
import {
  commitVersion,
  current,
  retire,
  updateProject,
  type Project,
  type Version,
} from './projects.ts'
import { layer, sha, type State, type Preview } from './runtime.ts'
import type { Backup } from './storage.ts'

export type Followup = { goal: string; runId: string; message: string; left: number }
type Hooks = {
  refresh: () => void
  state: (value: State) => void
  publish: (project: Project, preview: Preview, state: State) => void
}
type Mounted = {
  frame: ReturnType<typeof layer>
  slot: string
  state: State
  committed: boolean
  failed?: string
}
const sameData = (a: Backup, b: Backup) => JSON.stringify(a.data) === JSON.stringify(b.data)
const reviewedHashes = new Set([
  'd6ce8843e8ebbd0d316e3e16548aa8461e48a52d7f17315e75476f84c3020809',
  'd6031cac3dbd1e1b236b90e20667e62c3f2f5da9ba4db69cc272588ed841c4e6',
  'df1e4c2dbe1ab2a12d49bb2493ee492a73d90e913b79df52141fe65142325515',
])

/** A new task contains the frozen code and requirements only. Never serialize a Project as a request. */
function editTask(base: Project, goal: string): Submission {
  return {
    goal,
    title: base.item.title,
    requestId: crypto.randomUUID(),
    started: Date.now(),
    expected: null,
    base: {
      version: 'v' + base.version,
      revision: base.revision,
      code: base.item.code,
      materials: base.requirements.map((text, order) => ({
        id: 'goal-' + order,
        kind: 'requirement',
        text,
        order,
      })),
    },
  }
}

/** Both directions use a new local copy. Only forward changes contact the run gateway. */
export class Change {
  private abort = new AbortController()
  private client?: ClientRun
  private check?: Mounted
  private proof?: Claim
  private trial?: Mounted
  review?: Version
  private approve?: () => void
  private declined = false
  private published = false
  paused = false
  question?: Followup
  status?: RunStatus
  message = '核对当前版本'
  constructor(
    private readonly area: HTMLElement,
    private readonly base: Project,
    private old: Preview | undefined,
    readonly goal: string,
    readonly undo: boolean,
    private readonly hooks: Hooks,
    private readonly replyTo?: Followup,
  ) {}
  private progress(message: string) {
    this.message = message
    this.hooks.refresh()
  }
  /** Record an explicit user decision only for the currently visible, live trial. */
  decide(accept: boolean) {
    if (!this.review || !this.approve) return
    if (!accept) {
      this.declined = true
      this.cancel()
      return
    }
    if (!this.trial?.frame.active() || this.trial.failed) return this.cancel()
    const approve = this.approve
    this.approve = undefined
    approve()
  }
  cancel() {
    if (this.published) return
    this.abort.abort()
    if (this.client && this.status?.phase !== 'ended')
      void this.client.cancel().then((ok) => {
        if (!ok) this.progress('停止尚未确认')
      })
  }
  private guard() {
    this.abort.signal.throwIfAborted()
    if (!this.old?.active()) throw Error('当前预览已关闭，请重跑后再试')
  }
  private discard(m?: Mounted) {
    if (!m || m.committed) return
    m.frame()
    if (m.slot) void retire(m.slot)
  }
  /** The local copy is seeded only after the server run has ended. Its errors stay local. */
  private mount(item: Sample, seed?: Backup, sandbox = false): Promise<Mounted> {
    return new Promise((resolve, reject) => {
      const signal = this.abort.signal
      const abort = () => reject(Error('已停止'))
      signal.addEventListener('abort', abort, { once: true })
      const m = {} as Mounted
      m.slot = ''
      m.committed = false
      m.frame = layer(
        this.area,
        item,
        (next) => {
          m.state = next
          if (m.committed) {
            this.hooks.state(next)
            return
          }
          if (next.phase === 'failed') {
            m.failed = next.message
            if (seed) this.abort.abort(next.message)
          }
          if (next.phase === 'ready' || next.phase === 'failed') {
            signal.removeEventListener('abort', abort)
            resolve(m)
          }
        },
        {
          label: seed ? '本地复核' : '空数据试跑',
          seed: seed?.data,
          load: async () => undefined,
          save: async (value) => {
            if (!m.slot) {
              m.slot = value.slot
              return
            }
            if (m.committed) {
              await updateProject(item.id, { backup: value })
              return
            }
            if (seed && !sameData(value, seed) && !(sandbox && this.review)) {
              m.failed = '新版本改写了原记录'
              this.abort.abort(m.failed)
              throw Error(m.failed)
            }
          },
        },
        true,
      )
      if (seed) this.trial = m
      else this.check = m
    })
  }
  private async probe(claim: Claim) {
    this.guard()
    this.discard(this.check)
    this.proof = undefined
    this.progress('空数据试跑')
    const m = await this.mount({
      ...this.base.item,
      id: claim.instanceId,
      hash: claim.hash,
      code: claim.code,
    })
    if (m.failed) return m.state.diagnostic ?? 'SHELL_ERROR'
    this.proof = claim
    return 'ok'
  }
  private async generate(): Promise<Version> {
    const task = editTask(this.base, this.replyTo?.goal ?? this.goal)
    if (this.replyTo)
      task.continuation = {
        runId: this.replyTo.runId,
        kind: 'answer',
        answer: this.goal,
        clarification: null,
        demo: null,
      }
    this.client = new ClientRun(task, {
      progress: (s) => {
        this.status = s
        this.progress('执行修改 · 第 ' + s.turns + '/' + s.maxTurns + ' 轮')
      },
      connection: (s) => {
        if (s) this.progress(s)
      },
      probe: (claim) => this.probe(claim),
      remember: () => {
        /* An interrupted change restores the last committed project. */
      },
    })
    const result = await this.client.execute(false)
    this.guard()
    if (result.answer) {
      if (
        result.answer.source === 'Agent' &&
        result.answer.outcome === 'clarify' &&
        result.taskRemaining >= 3
      ) {
        this.question = {
          goal: this.goal,
          runId: result.runId,
          message: result.answer.message,
          left: Math.min(result.taskRemaining, 6),
        }
      }
      throw Error(result.answer.message)
    }
    const failure = runFailure(result)
    if (failure) throw Error(failure)
    if (result.reason === 'exhausted') throw Error('本次可用额度不足，请稍后重试')
    if (
      result.reason !== 'delivery_requested' ||
      !this.proof ||
      !this.check?.frame.active() ||
      !matches(this.proof, result.delivery) ||
      result.runId !== task.runId
    )
      throw Error('未获得当前修改的有效启动证据')
    const item = { ...this.base.item, hash: this.proof.hash, code: this.proof.code }
    if (item.hash === this.base.item.hash) throw Error('代码没有变化')
    return {
      item,
      version: this.base.sequence + 1,
      status: result,
      shell: SHELL_VERSION,
      requirements: replay
        ? sampleRequirements(this.base.requirements, this.goal)
        : [...this.base.requirements, this.instruction],
    }
  }
  private get instruction() {
    return this.replyTo
      ? [this.replyTo.goal, this.replyTo.message, this.goal].join('\n')
      : this.goal
  }
  /** Trial writes belong to a disposable origin. Recheck an untouched copy after approval. */
  private async requestReview(target: Version) {
    this.progress('正在准备试用副本')
    const snapshot = await this.old!.snapshot()
    const original = await this.latest()
    if (snapshot.slot !== original.slot || !sameData(snapshot, original))
      throw Error('本机记录尚未确认')
    const candidate = await this.mount(target.item, snapshot, true)
    const checked = await candidate.frame.snapshot()
    this.guard()
    if (candidate.failed || !sameData(checked, snapshot) || checked.slot === snapshot.slot)
      throw Error('试用副本核对失败')
    this.review = target
    candidate.frame.show(true)
    try {
      await new Promise<void>((resolve, reject) => {
        const signal = this.abort.signal
        signal.throwIfAborted()
        const cancel = () => reject(Error('已停止'))
        signal.addEventListener('abort', cancel, { once: true })
        this.approve = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        this.progress('试用副本已就绪，请检查功能和原有记录')
      })
      this.guard()
      const now = await this.latest()
      if (
        !candidate.frame.active() ||
        candidate.failed ||
        now.dataGeneration !== original.dataGeneration
      )
        throw Error('试用期间原作已变化，请重新核对')
      return original.dataGeneration
    } finally {
      this.approve = undefined
      this.review = undefined
      this.discard(candidate)
      if (!candidate.failed) this.trial = undefined
    }
  }
  private async latest() {
    const saved = await current()
    this.guard()
    if (
      !saved ||
      saved.item.id !== this.base.item.id ||
      saved.item.hash !== this.base.item.hash ||
      saved.revision !== this.base.revision ||
      saved.slot !== this.base.slot
    )
      throw Error('基准已失效，请重新打开作品')
    return saved
  }
  async execute(): Promise<void> {
    try {
      await this.latest()
      const target = this.undo ? this.base.previous : await this.generate()
      if (
        !target ||
        target.shell !== SHELL_VERSION ||
        target.item.hash !== target.status.delivery?.hash
      )
        throw Error('无法验证目标版本')
      this.discard(this.check)
      this.check = undefined
      this.guard()
      const approvedGeneration = interactive ? await this.requestReview(target) : undefined
      this.guard()
      this.paused = true
      this.progress('核实最新本机记录')
      const old = this.old!
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await old.snapshot(true)
        const base = await this.latest()
        if (interactive && base.dataGeneration !== approvedGeneration)
          throw Error('试用后原作记录已变化')
        if (!sameData(snapshot, base) || snapshot.slot !== base.slot) throw Error('最新记录未确认')
        this.progress('使用本机副本复核')
        const local = await this.mount(target.item, snapshot)
        if (local.failed) throw Error(local.failed)
        const copy = await local.frame.snapshot()
        this.guard()
        if (!sameData(copy, snapshot) || copy.slot === base.slot) throw Error('副本校验失败')
        const reviewed =
          (interactive && approvedGeneration === base.dataGeneration) ||
          (replay &&
            reviewedHashes.has(await sha(sourceOf(base.item.code))) &&
            exactVariant(base.item.code) &&
            exactVariant(target.item.code) &&
            (this.undo
              ? sourceOf(base.item.code) === sourceOf(target.item.code)
              : sampleEdit(base.item.code, this.goal) === target.item.code))
        if (!reviewed) throw Error('无法确认新旧行为兼容，未切换版本')
        const verified = await this.latest()
        if (verified.dataGeneration !== base.dataGeneration) {
          this.discard(local)
          this.trial = undefined
          continue
        }
        const active = () =>
          old.active() && local.frame.active() && !local.failed && !this.abort.signal.aborted
        this.progress('正在保存版本')
        const next = await commitVersion(
          base,
          target,
          copy,
          this.instruction,
          this.undo,
          this.abort.signal,
          active,
        )
        this.published = true
        local.committed = true
        old()
        this.old = undefined
        local.frame.show()
        this.hooks.publish(next, local.frame, local.state)
        void retire(base.slot)
        return
      }
      throw Error('记录持续变化，请稍后重试')
    } catch (e) {
      if (this.declined) throw Error('已放弃试用稿')
      if (this.trial?.failed) throw Error('本地复核失败，' + this.trial.failed)
      if (this.abort.signal.aborted) throw Error('已停止')
      throw e
    } finally {
      this.discard(this.check)
      this.discard(this.trial)
    }
  }
}
