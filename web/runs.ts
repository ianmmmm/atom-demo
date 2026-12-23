import type { Base } from '../server/agent/context.ts'
import { debugSnapshot, setDebug } from './debug.ts'
import type { Run } from '../server/agent/runtime.ts'
import type { Evidence, Answer } from '../server/agent/tools.ts'
import { SHELL_VERSION } from '../shared/contracts.ts'
import type { Pointer } from './projects.ts'

export type RunStatus = ReturnType<Run['status']> & {
  delivery?: Evidence
  reason?: string
  answer?: Answer
  detail?: string
}
export type Claim = Evidence & { code: string }
const issues = new Map([
  ['OUTPUT_LIMIT', '模型输出达到长度上限，回复不完整'],
  ['NO_CALL', '模型没有返回工具调用'],
  ['MULTIPLE_CALLS', '模型同时请求多个工具，本轮均未执行'],
  ['MIXED_PROTOCOL', '回复混用了不同的工具调用格式'],
  ['REFUSAL', '模型拒绝了本次请求'],
  ['CONTENT_FILTER', '模型服务拦截了本次输出'],
  ['PROVIDER_ERROR', '模型服务返回错误'],
  ['RESPONSE_STATUS', '模型未完成本轮回复'],
  ['INVALID_OUTPUT', '模型回复缺少有效的输出列表'],
  ['INVALID_TEXT', '模型附加文本的格式异常'],
  ['INVALID_ITEM', '模型输出包含无效条目'],
  ['ITEM_METADATA', '模型输出的顺序编号无效'],
  ['DENIED', '本轮不允许调用该工具'],
  ['POLICY', '草稿未通过代码安全检查，已阻止运行'],
  ['REPLAY', '收到重复的响应或工具调用，已停止'],
  ['USAGE_UNKNOWN', '云端未返回可核实的用量'],
  ['ATTRIBUTION', '无法核对返回结果的模型或响应标识'],
  ['INVALID_MESSAGE', '模型消息格式不符合预期'],
  ['UNSUPPORTED_ITEM', '模型返回了不支持的输出类型'],
  ['ITEM_STATUS', '模型返回的工具调用或消息尚未完成'],
  ['CALL_FIELDS', '工具调用包含不支持的字段'],
  ['CALL_ID', '工具标识无效'],
  ['CALL_ARGUMENTS', '工具参数缺失或过长'],
  ['INVALID_ARGUMENTS', '工具参数未通过校验'],
  ['INVALID_JSON', '模型回复或工具参数不是完整的 JSON'],
  ['UPSTREAM_HTTP', '云端接口拒绝请求或返回了意外格式'],
  ['UPSTREAM_UNKNOWN', '云端连接中断'],
  ['CONTEXT_HISTORY', '本次任务的代码和执行记录过长，请缩小改动范围'],
  ['CONTEXT_BASE', '当前版本的代码和要求过长，无法提交'],
])
export function issueText(code: string) {
  return issues.get(code) ?? code
}
/** Describe the current run only. Untrusted provider messages never reach the UI. */
export function runFailure(result: RunStatus): string | undefined {
  if (result.detail === 'POLICY' && result.policy) {
    const { rule, line, column } = result.policy
    const where = line ? '第 ' + line + ' 行、第 ' + column + ' 列' : '脚本边界'
    return '代码安全检查拦截了草稿的' + where + '（' + rule + '），未运行该草稿'
  }
  const text = issues.get(result.detail ?? '')
  if (!text) return
  return result.events.some((e) => e.correction) ? '已尝试纠正一次。' + text : text
}
type Continuation = {
  runId: string
  kind: 'answer' | 'demo'
  answer: string | null
  clarification: { question: string; answer: string } | null
  demo: string | null
}
export type Submission = {
  requestId: string
  goal: string
  title: string
  dialogue?: { message: string; reply: string }[]
  base?: Base
  expected: Pointer | null
  started: number
  continuation?: Continuation
  retryOf?: string
  runId?: string
}
export const replay = document.documentElement.dataset.mode === 'replay'
export const interactive = document.documentElement.dataset.interactive === 'true'
type Session = { csrf: string; generation: boolean; remaining: number }

/** Test availability without submitting any prompt or reserving a turn. */
export async function availability(
  signal: AbortSignal,
): Promise<'closed' | 'limited' | 'ready' | 'window'> {
  const response = await fetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  })
  if (response.status === 403) return 'window'
  if (!response.ok) throw Error('无法检查云端连接')
  const info: Session = await response.json()
  if (!info.generation) return 'closed'
  return info.remaining >= 3 ? 'ready' : 'limited'
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Compare all launch identifiers. A report by itself never grants local adoption. */
export function matches(last: Claim | undefined, delivery: Evidence | undefined): boolean {
  return (
    !!last &&
    !!delivery &&
    last.shell === SHELL_VERSION &&
    last.policy === 'local-v1' &&
    (['hash', 'ref', 'probeId', 'instanceId', 'shell', 'policy'] as const).every(
      (k) => last[k] === delivery[k],
    )
  )
}

class Rejected extends Error {
  constructor(
    public status: number,
    code: string,
  ) {
    super(
      code === 'BUSY'
        ? '另一项任务正在执行，请稍后再试。'
        : status === 401 || status === 403
          ? '会话已失效，请重新提交。'
          : status === 404
            ? '原任务不存在或已过期，未重新发送。'
            : status === 409
              ? '原任务状态已变化，无法继续。'
              : status === 503
                ? '生成入口已关闭，已保存的作品仍可使用。'
                : '请求未被接受，请检查内容后重试。',
    )
  }
}

type Callbacks = {
  progress: (status: RunStatus) => void
  connection: (message: string) => void
  probe: (claim: Claim) => Promise<string>
  remember: () => void
}

/** One submission, with bounded lookup and idempotent receipt recovery. Never replay the create POST. */
export class ClientRun {
  private csrf = ''
  private controller = new AbortController()
  private claimed = new Set<string>()
  constructor(
    private readonly task: Submission,
    private readonly cb: Callbacks,
  ) {}
  get signal() {
    return this.controller.signal
  }
  private async request<T>(
    path: string,
    body?: object,
    signal: AbortSignal = this.signal,
  ): Promise<T> {
    signal.throwIfAborted()
    const res = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'Content-Type': 'application/json', 'X-Atom-CSRF': this.csrf } : {},
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
    })
    if (!res.ok) {
      if (res.status >= 500 && res.status !== 503) throw Error('服务连接中断')
      throw new Rejected(res.status, (await res.json().catch(() => ({}))).error)
    }
    return res.json()
  }
  private async recover<T>(path: string, body?: object): Promise<T> {
    for (let i = 0; ; i++) {
      this.signal.throwIfAborted()
      try {
        const value = await this.request<T>(path, body)
        this.signal.throwIfAborted()
        this.cb.connection('')
        return value
      } catch (e) {
        if (
          e instanceof Rejected &&
          !(e.status === 404 && path.startsWith('run-requests/') && i < 3)
        )
          throw e
        this.signal.throwIfAborted()
        if (i >= 6) throw Error('连接中断，已停止接收。原任务可能仍在运行。')
        this.cb.connection('连接中断，正在查询原任务…')
        await wait(Math.min(1200, 180 * (i + 1)))
      }
    }
  }
  /** Stop local consumers immediately. The remote stop may be unconfirmed. */
  async cancel(): Promise<boolean> {
    this.controller.abort()
    if (!this.csrf) return true
    try {
      await this.request(
        'run-requests/' + this.task.requestId + '/cancel',
        {},
        AbortSignal.timeout(3500),
      )
      return true
    } catch {
      return false
    }
  }
  dispose() {
    this.controller.abort()
  }
  async execute(resume: boolean): Promise<RunStatus> {
    const debug = interactive && !resume && debugSnapshot().enabled
    const session = await this.recover<Session>('session', {})
    this.csrf = session.csrf
    const { requestId, goal, continuation, retryOf, base } = this.task
    if (!resume) {
      if (!session.generation) throw Error('生成入口已关闭，本次未调用模型。已保存的作品仍可使用。')
      if (!replay && session.remaining < 3)
        throw Error('剩余请求不足以生成新应用，本次未调用模型。')
      try {
        this.task.runId = (
          await this.request<{ runId: string }>('runs', {
            debug: debug || undefined,
            requestId,
            goal,
            continuation,
            retryOf,
            base,
          })
        ).runId
      } catch (e) {
        if (e instanceof Rejected) throw e
        this.cb.connection('正在找回原任务…')
      }
    }
    if (!this.task.runId)
      this.task.runId = (await this.recover<{ runId: string }>('run-requests/' + requestId)).runId
    this.signal.throwIfAborted()
    this.cb.remember()
    const path = 'runs/' + this.task.runId
    for (;;) {
      const status = await this.recover<RunStatus>(path)
      if (status.runId !== this.task.runId) throw Error('任务身份不匹配')
      if (
        debug &&
        debugSnapshot().enabled &&
        (debugSnapshot().runId !== status.runId ||
          debugSnapshot().revision !== status.events.length)
      )
        setDebug({
          enabled: true,
          runId: status.runId,
          revision: status.events.length,
          ended: status.phase === 'ended',
          detail: status.detail,
        })
      this.cb.progress(status)
      if (status.phase === 'ended') return status
      if (status.phase === 'probing' && status.probeId) {
        const probeId = status.probeId
        if (status.claimed && !this.claimed.has(probeId))
          throw Error('原试跑页已离开，不能在新页面接管。')
        if (!this.claimed.has(probeId)) {
          this.claimed.add(probeId)
          const claimKey = crypto.randomUUID()
          const claim = await this.recover<Claim>(path + '/probes/' + probeId + '/claim', {
            claimKey,
          })
          if (
            claim.probeId !== probeId ||
            claim.shell !== SHELL_VERSION ||
            claim.policy !== 'local-v1'
          )
            throw Error('试跑环境不匹配')
          const { ref, hash, instanceId } = claim
          const result = await this.cb.probe(claim)
          await this.recover(path + '/observation', {
            probeId,
            claimKey,
            instanceId,
            hash,
            ref,
            result,
          })
          continue
        }
      }
      await wait(300)
    }
  }
}
