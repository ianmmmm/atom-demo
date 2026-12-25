import type { Target } from '../submission.ts'
import type { ImportIssue } from '../../server/execution/import-issue.ts'
export type Project = {
  target?: Target
  phase?: string
  id: string
  revision: number
  latest: string | null
  seq: number
  state?: string
  title?: string
  updated?: string
}
export type Receipt = {
  profile?: string | null
  deadline?: string
  phase?: string
  turn?: number
  projectId: string
  requestId: string
  runId: string
  state: string
}
export type Delta = { path: string; kind: 'added' | 'modified' | 'deleted' }
export type Card = {
  id: string
  revision: number
  profile: string
  changes: Delta[]
  bytes?: number
}
export type Snapshot = Card & {
  evidence?: { npmLock?: import('../npm-lock.ts').NpmLock }
  parent: string | null
  candidate: { files: { path: string; source: string }[] }
}
export type Entry = {
  seq: number
  id: string
  run: string
  created: string
  payload: {
    kind: 'user' | 'result' | 'retry'
    text?: string
    message?: string
    state?: string
    tools?: {
      turn: number
      tool: string
      code?: string
      diagnostic?: ImportIssue
      repairRequested?: boolean
    }[]
    snapshot?: Card
    version?: number
    target?: string
    restored?: number
    browserOnly?: boolean
    managed?: boolean
    built?: boolean
    turns?: number
    origin?: 'sample' | 'cloud' | 'platform'
    elapsedMs?: number
    corrections?: { turn: number; issue: string }[]
    reason?: string
  }
}
export type History = { project: Project; active: Receipt | null; events: Entry[]; cursor: number }
export type Session = {
  csrf: string
  unified?: boolean
  browserId?: string
  generation: boolean
  sample: boolean
  dynamic?: boolean
  collections?: boolean
  preview?: boolean
  versions?: boolean
}
const messages: Record<string, string> = {
  TARGET: '项目运行方式不匹配，请刷新后重试。',
  NOT_PAIRED: '当前浏览器尚未授权，请回首页查看授权标识。',
  PREVIEW_BUSY: '预览服务忙或记录已达上限，请稍后重新打开。',
  PREVIEW_DOWN: '暂时无法连接预览服务，草稿仍可查看。',
  BAD_RELEASE: '构建产物与草稿不匹配，已停止加载。',
  NOT_REVIEWED: '这份草稿没有匹配的预审产物，可继续查看源码。',
  DRAFT_CONFLICT: '草稿与正式数据发生冲突，已保留两份数据。请重新打开查看。',
  STALE_PREVIEW: '试用数据已更新或已过期，请重新打开。',
  SESSION: '浏览器身份已过期，请刷新页面。',
  BUSY: '项目正在处理另一条请求，已保留输入。',
  REPLY: '这条提问已经失效，请检查最新对话。',
  RETRY: '当前草稿已更新，请重新提出需求。',
  STALE_BASE: '另一窗口更新了草稿，请查看后再发送。',
  CREDENTIAL: '请先移除输入中的密钥或凭据。',
  NOT_FOUND: '未找到记录或无权访问。',
  CAPACITY: '已达到项目或请求上限，现有草稿仍可查看。',
  RATE: '操作太频繁，请稍后再试。',
  PROJECT_LIMIT: '项目数已达上限。',
  CSRF: '浏览器身份或生成模式已变化，请刷新后确认再发送。',
  REQUEST_CONFLICT: '请求内容发生变化，请重新检查对话。',
  UNAVAILABLE: '服务暂不可用，请稍后重试。',
}
export class ApiError extends Error {
  constructor(readonly code: string) {
    super(messages[code] ?? '请求未完成，请稍后重试。')
  }
}
/** Request only same-origin project endpoints. A failed POST is never retried automatically. */
export async function api<T>(
  path: string,
  body?: object,
  csrf?: string,
  timeout = 25000,
): Promise<T> {
  const res = await fetch('/api/b1/' + path, {
    signal: AbortSignal.timeout(timeout),
    cache: 'no-store',
    ...(body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-atom-csrf': csrf ?? '' },
          body: JSON.stringify(body),
        }
      : {}),
  })
  const value = await res.json()
  if (!res.ok) throw new ApiError(value.error)
  return value
}
export const problem = (error: unknown) =>
  error instanceof ApiError ? error.message : '连接中断，请检查网络后重试。'
export const source = (project: string, id: string) =>
  api<Snapshot>('projects/' + project + '/snapshots/' + id)

/** Drain pages by server cursor. Never replace a newer result with a stale read. */
export async function timeline(id: string, previous?: History): Promise<History> {
  let cursor = previous?.cursor ?? 0
  let events = previous?.events ?? []
  for (;;) {
    const page = await api<History>('projects/' + id + '/events/' + cursor)
    if (page.events.length) events = events.concat(page.events)
    if (page.cursor >= page.project.seq) return { ...page, events }
    if (page.cursor <= cursor) throw new Error('CURSOR')
    cursor = page.cursor
  }
}

export function local(key: string, value?: string): string {
  try {
    if (value === undefined) return sessionStorage.getItem('b1.' + key) ?? ''
    if (value) sessionStorage.setItem('b1.' + key, value)
    else sessionStorage.removeItem('b1.' + key)
  } catch {
    /* Private browsing may disable optional tab-local recovery. */
  }
  return ''
}
