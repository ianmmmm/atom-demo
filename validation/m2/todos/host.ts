import {
  change,
  decode,
  Problem,
  modes,
  type Write,
  type View,
  type Mode,
  type Action,
} from './domain.ts'
import type { Opened, Receipt } from './store.ts'
const frame = document.querySelector('iframe')!
const status = document.querySelector<HTMLElement>('#status')!
const warning = document.querySelector<HTMLElement>('#warning')!
const tabs = Array.from(
  document.querySelectorAll<HTMLButtonElement>('nav button'),
)
const channel = new MessageChannel()
let session: Opened | undefined,
  pending: Write | undefined,
  busy = false,
  error = '',
  reload = false
let mode: Mode = 'current'
const messages: Record<string, string> = {
  DENIED: '当前会话无权访问，请检查浏览器 Cookie。',
  INVALID: '请检查任务内容。',
  CONFLICT: '另一页面已更新清单，请重新读取。',
  REUSED: '操作已发生变化，请重新读取。',
  LIMIT: '演示容量已满。',
  BUSY: '请求频繁，请稍后重试。',
}
/** Send same-origin requests from the trusted shell only. */
async function post<T>(path: string, value: object): Promise<T> {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(12000),
  })
  const result = await response.json()
  if (!response.ok) throw new Problem(response.status, result.error)
  return result as T
}
function paint(): void {
  const copy = mode !== 'current'
  status.textContent = busy
    ? pending
      ? '保存中…'
      : '读取中…'
    : error
      ? pending
        ? '待确认'
        : '需处理'
      : copy
        ? '临时副本'
        : '已保存到云端'
  warning.hidden = !copy
  warning.textContent =
    (mode === 'trial' ? '候选试用' : '历史预览') +
    ' · 使用当前数据的副本，离开后放弃本次修改。'
  tabs.forEach((b) => {
    b.disabled = busy || !!pending
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode))
  })
  const view: View = {
    mode,
    state: session?.state ?? { items: [], revision: 0 },
    busy,
    error,
    retry: reload || !!pending,
  }
  channel.port1.postMessage(view)
}
/** Always resolve the same project on retry, including after a server restart. */
async function open(target: Mode): Promise<void> {
  const previous = session
  const next = await post<Opened>('open', {
    mode: target,
    project: previous?.project,
  })
  if (previous)
    void post('close', { preview: previous.preview }).catch(() => {
      console.warn('Preview will expire automatically')
    })
  session = next
  mode = target
}
/** Restore a short-lived grant once if needed. Never replace a pending operation ID. */
async function save(w: Write): Promise<void> {
  const send = () =>
    post<Receipt>('write', {
      project: session!.project,
      preview: session!.preview,
      write: w,
    })
  let r: Receipt
  try {
    r = await send()
  } catch (e) {
    if (!(e instanceof Problem && e.status === 410)) throw e
    await open('current')
    r = await send()
  }
  if (r.id !== w.id || r.revision !== w.revision + 1)
    throw new Error('Receipt mismatch')
  if (session!.state.revision === w.revision)
    session!.state = change(session!.state, w)
  else await open('current')
  pending = undefined
}
/** Serialize mode changes and writes. Only local copies can be changed outside current mode. */
async function run(target: Mode, action?: Action): Promise<void> {
  if (busy || (pending && (action || target !== mode))) return
  busy = true
  error = ''
  reload = false
  try {
    if (session && action) {
      const w = decode({
        action,
        id: crypto.randomUUID(),
        revision: session.state.revision,
      })
      if (mode === 'current') pending = w
      else {
        session.state = change(session.state, w)
        return
      }
    }
    paint()
    if (pending) await save(pending)
    else await open(target)
  } catch (e) {
    if (e instanceof Problem && e.status < 500 && e.status !== 429) {
      pending = undefined
      error = messages[e.message] ?? '会话已过期，请重新读取。'
      reload = true
    } else {
      error = pending
        ? '保存结果待确认，请重试同一操作。'
        : '暂时无法读到云端数据，请重试。'
      reload = true
    }
  } finally {
    busy = false
    paint()
  }
}
tabs.forEach(
  (b) =>
    (b.onclick = () => {
      const m = b.dataset.mode as Mode
      if (modes.includes(m) && m !== mode) void run(m)
    }),
)
channel.port1.onmessage = ({ data }) => {
  if (data?.retry === true && reload) void run(mode)
  else if (data?.action && session && !reload) void run(mode, data.action)
}
window.addEventListener('beforeunload', (e) => {
  if (pending) {
    e.preventDefault()
    e.returnValue = true
  }
})
frame.addEventListener(
  'load',
  () => {
    frame.contentWindow!.postMessage('start', '*', [channel.port2])
    void run('current')
  },
  { once: true },
)
frame.src = '/frame'
