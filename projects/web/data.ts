export type Project = {
  id: string
  revision: number
  latest: string | null
  seq: number
  title?: string
  updated?: string
}
export type Receipt = { projectId: string; requestId: string; runId: string; state: string }
export type Delta = { path: string; kind: 'added' | 'modified' | 'deleted' }
export type Card = { id: string; revision: number; profile: string; changes: Delta[] }
export type Snapshot = Card & {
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
    tools?: { turn: number; tool: string }[]
    snapshot?: Card
    turns?: number
    reason?: string
  }
}
export type History = { project: Project; active: Receipt | null; events: Entry[]; cursor: number }
export type Session = { csrf: string; generation: boolean; sample: boolean }
const messages: Record<string, string> = {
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
  CSRF: '浏览器身份已变化，请刷新。',
  REQUEST_CONFLICT: '请求内容发生变化，请重新检查对话。',
  UNAVAILABLE: '服务暂不可用，请稍后重试。',
}
export class ApiError extends Error {
  constructor(readonly code: string) {
    super(messages[code] ?? '请求未完成，请稍后重试。')
  }
}
/** Request only same-origin project endpoints. A failed POST is never retried automatically. */
export async function api<T>(path: string, body?: object, csrf?: string): Promise<T> {
  const res = await fetch('/api/b1/' + path, {
    signal: AbortSignal.timeout(25000),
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
