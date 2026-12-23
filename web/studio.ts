import { Change, type Followup } from './changes.ts'
import { SHELL_VERSION, type Sample } from '../shared/contracts.ts'
import { layer, type Preview, type State } from './runtime.ts'
import {
  adopt,
  current,
  initialVersion,
  updateProject,
  type FeedbackTarget,
  type Project,
} from './projects.ts'
import {
  ClientRun,
  matches,
  runFailure,
  type RunStatus,
  type Claim,
  type Submission,
} from './runs.ts'
import type { Backup } from './storage.ts'

export const pendingKey = 'atom:pending'
const message = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重新打开')
const failures: Record<string, string> = {
  unverified: '未完成启动验证',
  expired: '任务已超时',
  denied: '本次操作未通过安全检查',
  cancelled: '任务已停止',
  failed: '任务中断，未交付应用',
  exhausted: '可用轮数或用量已耗尽',
  no_progress: '多次操作没有进展，已停止',
  stopped: '本次执行已结束，未交付应用',
}

/** Own a single page, live preview and attempt. Closing revokes all pending local writes. */
export class Studio {
  status?: RunStatus
  state: State = { phase: 'idle', message: '' }
  connection = ''
  error = ''
  notice = ''
  busy = true
  saving = false
  replacement = false
  adopted = false
  project?: Project
  candidate?: Sample
  private proof?: Claim
  private disposeFrame?: Preview
  change?: Change
  question?: Followup
  changeError = ''
  failedChange?: RunStatus
  private client: ClientRun
  private latest?: Backup
  private saveController?: AbortController
  private closed = false
  constructor(
    readonly task: Submission,
    private readonly area: HTMLElement,
    private readonly render: () => void,
  ) {
    this.client = new ClientRun(task, {
      progress: (s) => {
        this.status = s
        this.refresh()
      },
      connection: (s) => {
        this.connection = s
        this.refresh()
      },
      probe: (claim) => this.probe(claim),
      remember: () => this.remember(),
    })
  }
  get saved() {
    return !!this.project && this.adopted
  }
  get open() {
    return (
      !this.change?.paused &&
      !!this.project &&
      !this.replacement &&
      this.state.phase === 'ready' &&
      !this.busy
    )
  }
  private refresh() {
    if (!this.closed) this.render()
  }
  private remember() {
    sessionStorage.setItem(pendingKey, JSON.stringify(this.task))
  }
  private forget() {
    try {
      sessionStorage.removeItem(pendingKey)
    } catch {
      this.notice = '无法清理本页恢复记录'
    }
  }
  dispose() {
    this.closed = true
    this.change?.cancel()
    this.client.dispose()
    this.saveController?.abort()
    this.disposeFrame?.()
  }
  stopPreview() {
    if (!this.saved || this.busy) return
    this.disposeFrame?.()
    this.proof = undefined
    this.state = { phase: 'stopped', message: '已停止预览，可以重新运行。' }
    this.refresh()
  }
  async stop() {
    if (this.change) {
      this.change.cancel()
      return
    }
    if (!this.busy || this.closed) return
    this.saveController?.abort()
    this.disposeFrame?.()
    this.proof = undefined
    this.busy = false
    this.forget()
    if (!this.adopted) this.project = undefined
    this.state = { phase: 'stopped', message: '已停止接收结果' }
    this.error = '已停止接收结果'
    this.connection = ''
    this.refresh()
    const ok = await this.client.cancel()
    if (!ok) this.notice = '停止尚未确认，原任务可能仍在运行。'
    this.refresh()
  }
  /** Only explicit submission starts a new run. Recovery queries by the existing request ID. */
  async start(resume: boolean) {
    try {
      this.remember()
      const result = await this.client.execute(resume)
      if (this.closed || !this.busy) return
      this.connection = ''
      if (result.reason === 'delivery_requested') {
        if (
          !this.proof ||
          !matches(this.proof, result.delivery) ||
          this.state.phase !== 'ready' ||
          !this.candidate ||
          !this.latest
        )
          throw Error('原试跑实例已失效，未采用本次结果。')
        this.project = {
          ...this.latest,
          ...initialVersion(this.task),
          item: this.candidate,
          submission: { ...this.task, expected: null },
          status: result,
          revision: 1,
          dataGeneration: 0,
          demo:
            !!this.task.continuation &&
            (this.task.continuation.kind === 'demo' || !!this.task.continuation.demo),
          shell: SHELL_VERSION,
        }
        this.replacement = !!this.task.expected
        if (!this.replacement) await this.save()
      } else {
        this.disposeFrame?.()
        if (!result.answer)
          this.error = runFailure(result) ?? failures[result.reason ?? ''] ?? '本次任务未完成'
      }
    } catch (e) {
      if (this.closed || !this.busy) return
      this.disposeFrame?.()
      this.error = message(e)
      this.connection = ''
    } finally {
      if (!this.closed) {
        this.forget()
        this.busy = false
        this.refresh()
      }
    }
  }
  /** Never mount business records in a probe. The very same document must survive through delivery. */
  private probe(claim: Claim): Promise<string> {
    this.disposeFrame?.()
    this.proof = undefined
    this.latest = undefined
    const item = (this.candidate = {
      id: this.task.runId!,
      title: this.task.title,
      description: this.task.goal,
      hash: claim.hash,
      code: claim.code,
    })
    return new Promise((resolve, reject) => {
      const controller = this.client.signal
      const abort = () => reject(Error('已停止'))
      controller.addEventListener('abort', abort, { once: true })
      const done = (result: string) => {
        controller.removeEventListener('abort', abort)
        resolve(result)
      }
      this.disposeFrame = layer(
        this.area,
        item,
        (next) => {
          this.state = next
          if (next.phase === 'failed') {
            this.proof = undefined
            this.saveController?.abort()
            this.replacement = false
            this.error = next.message
            done(next.diagnostic ?? 'SHELL_ERROR')
          }
          if (next.phase === 'ready' && !this.proof) {
            this.proof = claim
            this.error = ''
            done('ok')
          }
          this.refresh()
        },
        {
          load: async () => undefined,
          save: async (value) => {
            this.latest = value
            if (this.adopted) await updateProject(item.id, { backup: value })
          },
        },
      )
    })
  }
  /** Atomically adopt a confirmed live instance. A failed write leaves the old pointer intact. */
  async save() {
    const p = this.project
    if (
      !p ||
      this.saving ||
      this.closed ||
      this.saved ||
      !this.latest ||
      !matches(this.proof, p.status.delivery) ||
      this.state.phase !== 'ready'
    )
      return
    this.saving = true
    this.saveController = new AbortController()
    this.refresh()
    try {
      const initial = this.latest
      Object.assign(p, initial)
      await adopt(this.task.expected, p, this.saveController.signal)
      this.adopted = true
      this.replacement = false
      this.notice = ''
      this.markSaved()
      if (initial !== this.latest) await updateProject(p.item.id, { backup: this.latest })
    } catch (e) {
      if (!this.closed && !this.saveController.signal.aborted) {
        this.replacement = false
        this.notice =
          (this.adopted
            ? '作品已保存，最新应用记录未同步。'
            : '保存失败，关闭页面会丢失当前试用。') + message(e)
      }
    } finally {
      this.saving = false
      this.refresh()
    }
  }
  private markSaved() {
    if (!this.closed) history.replaceState(null, '', '#work/' + this.project!.item.id)
  }
  /** Local re-open always re-reads the slot under the per-project preview lock. */
  reopen(project: Project) {
    this.disposeFrame?.()
    this.project = project
    this.adopted = true
    this.status = project.status
    this.candidate = project.item
    this.busy = false
    this.error = ''
    this.markSaved()
    this.disposeFrame = layer(
      this.area,
      project.item,
      (next) => {
        this.state = next
        if (next.phase === 'failed') this.error = next.message
        this.refresh()
      },
      {
        load: async () => {
          const saved = await current()
          if (
            !saved ||
            saved.item.id !== project.item.id ||
            saved.item.hash !== project.item.hash ||
            saved.revision !== project.revision ||
            saved.slot !== project.slot
          )
            throw Error('原作已更改')
          return saved
        },
        save: async (backup) => {
          await updateProject(project.item.id, { backup })
        },
      },
    )
  }
  /** A change keeps the current app usable until the local verification starts. */
  async revise(goal: string, undo = false): Promise<boolean> {
    const p = this.project
    if (
      this.busy ||
      this.closed ||
      !this.open ||
      !p ||
      !this.saved ||
      !this.disposeFrame ||
      this.change ||
      !goal ||
      (undo && !p.previous)
    )
      return false
    this.changeError = ''
    this.failedChange = undefined
    this.notice = ''
    const action = new Change(
      this.area,
      p,
      this.disposeFrame,
      goal,
      undo,
      {
        refresh: () => this.refresh(),
        state: (next) => {
          this.state = next
          if (next.phase === 'failed') this.error = next.message
          this.refresh()
        },
        publish: (next, frame, state) => {
          this.project = next
          this.candidate = next.item
          this.status = next.status
          this.disposeFrame = frame
          this.state = state
          if (this.closed) frame()
        },
      },
      undo ? undefined : this.question,
    )
    this.question = undefined
    this.change = action
    this.refresh()
    try {
      await action.execute()
      return true
    } catch (e) {
      if (!this.closed) {
        if (action.paused) this.reopen(p)
        this.question = action.question
        if (action.status?.phase === 'ended' && !action.status.answer && !action.status.delivery)
          this.failedChange = action.status
        this.changeError = action.question
          ? ''
          : message(e).replace(/。$/, '') + '。已保留 V' + p.version + '。'
      }
      return false
    } finally {
      this.change = undefined
      this.refresh()
    }
  }
  /** Apply feedback to the version selected when the user opened the form. */
  async feedback(target: FeedbackTarget, text: string): Promise<boolean> {
    const p = this.project
    if (!p || !this.saved || p.item.id !== target.projectId) return false
    try {
      const next = await updateProject(p.item.id, { feedback: text, target })
      if (p === this.project && next.revision === p.revision) {
        p.feedback = next.feedback
        p.previous = next.previous
        p.feedbackHistory = next.feedbackHistory
      }
      return true
    } catch (e) {
      this.notice = '反馈未保存。' + message(e)
      return false
    } finally {
      this.refresh()
    }
  }
}
