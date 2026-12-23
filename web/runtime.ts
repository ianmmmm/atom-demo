import { wrap, type Sample, type Phase, type Snapshot } from '../shared/contracts.ts'
import { backup, validSnapshot, type Backup } from './storage.ts'

export type State = {
  phase: Phase
  message: string
  confirmed?: number
  diagnostic?: 'START_ERROR' | 'EMPTY_ROOT' | 'SHELL_ERROR' | 'STORAGE_ERROR'
}
export interface PreviewStore {
  label?: string
  seed?: Snapshot
  load: () => Promise<Backup | undefined>
  save: (value: Backup) => Promise<void>
}
export const previewLock = (item: Pick<Sample, 'id' | 'hash'>) =>
  'archive:' + item.id + ':' + item.hash
const timeout = 5000
export const hosted =
  typeof document !== 'undefined' && document.documentElement.dataset.hosted === 'true'
const validNonce = (n: unknown): n is string => typeof n === 'string' && /^[a-f0-9-]{36}$/.test(n)

export async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
}

/** Mount a document with the minimum permissions for this role. A second load invalidates it. */
function frame(
  container: HTMLElement,
  src: string,
  title: string,
  watch: boolean,
  fail: () => void,
): HTMLIFrameElement {
  const child = document.createElement('iframe')
  child.title = title
  child.sandbox.add('allow-scripts')
  if (!hosted) child.sandbox.add('allow-same-origin')
  if (!watch) child.sandbox.add('allow-forms')
  child.hidden = watch
  child.referrerPolicy = 'no-referrer'
  let loaded = false
  child.onload = () => {
    if (loaded) fail()
    loaded = true
  }
  child.src = src
  container.append(child)
  return child
}

export type Preview = (() => void) & {
  snapshot: (pause?: boolean) => Promise<Backup>
  active: () => boolean
}

/** Mount a candidate in its own origin. Dispose synchronously to reject all late events. */
export function preview(
  container: HTMLElement,
  item: Sample,
  update: (next: State) => void,
  fresh = false,
  store?: PreviewStore,
): Preview {
  const key = item.id + ':' + item.hash
  let closed = false,
    running = false,
    healthyAt = 0,
    burst = 0,
    windowStart = 0
  let paused = false
  let snapshot: Preview['snapshot'] = async () => {
    throw Error('预览未就绪')
  }
  let readback: ((rows: Snapshot) => void) | undefined
  let release!: () => void
  let writes = Promise.resolve()
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new AbortController()
  const lockWait = window.setTimeout(() => waiting.abort(), 1000)
  const deadline = performance.now() + timeout
  const timer = window.setInterval(() => {
    if (paused) return
    if (!running && performance.now() >= deadline) fail('启动超时，已停止接收结果')
    if (running && document.visibilityState === 'visible' && performance.now() - healthyAt > 12000)
      fail('预览失去响应')
  }, 200)
  let receive: ((event: MessageEvent) => void) | undefined
  let channel: MessagePort | undefined
  function dispose(): void {
    if (closed) return
    closed = true
    clearTimeout(lockWait)
    waiting.abort()
    clearInterval(timer)
    if (receive) window.removeEventListener('message', receive)
    channel?.close()
    container.replaceChildren()
    release()
  }
  function fail(message: string, diagnostic: State['diagnostic'] = 'SHELL_ERROR'): void {
    if (closed) return
    dispose()
    update({ phase: 'failed', message, diagnostic })
  }

  /** Lock the saved origin until the last accepted write settles. Never mount over a mismatched backup. */
  async function mount(lock: Lock | null): Promise<void> {
    if (closed) return
    clearTimeout(lockWait)
    if (!lock) return fail(store ? '另一标签页正在使用这份作品' : '另一标签页正在使用这份样本')
    if ((await sha(item.code)) !== item.hash) return fail('样本校验失败')
    const script = wrap(item.code),
      digest = await sha(script)
    const previous = fresh ? undefined : store ? await store.load() : await backup(key)
    const persist = store?.save ?? ((value: Backup) => backup(key, value))
    if (closed) return
    const slot = previous?.slot ?? crypto.randomUUID().replaceAll('-', '')
    if (!/^[0-9a-f]{32}$/.test(slot) || (previous && !validSnapshot(previous.data)))
      return fail('存储信息异常')
    if (!previous && !fresh) await persist({ slot, data: [] })
    if (closed) return
    const origin = hosted
      ? location.origin
      : 'https://' + slot + '.preview.localhost:' + location.port
    const navigation = () => fail('预览页面发生跳转')
    let candidate: HTMLIFrameElement | undefined,
      nonce = '',
      monitor = '',
      revision = 0
    let pending: Snapshot | undefined
    let confirmed = previous?.data ?? store?.seed ?? []
    let seeding = false
    if (!validSnapshot(confirmed)) return fail('记录副本无法读取', 'STORAGE_ERROR')
    const save = (data: Snapshot) => {
      if (fresh) return
      const current = ++revision
      update({ phase: 'ready', message: '正在保存本机记录' })
      writes = writes
        .then(async () => {
          if (closed) return
          await persist({ slot, data })
          confirmed = data
          if (!closed && current === revision)
            update({ phase: 'ready', message: '本机记录已确认', confirmed: current })
        })
        .catch(() => fail('保存失败，保留上次确认的副本'))
    }
    const openCandidate = () => {
      candidate = frame(
        container,
        origin + '/shell/' + digest,
        store?.label ?? '应用预览',
        false,
        navigation,
      )
      candidate.inert = true
    }
    const observer = hosted
      ? undefined
      : frame(container, origin + '/observe', '本机记录观察', true, navigation)
    /** Detach the old writer before the last read. Keep its lock until the pointer transaction ends. */
    snapshot = async (pause = false) => {
      if (closed || !running || readback) throw Error('预览已失效')
      if (pause) {
        paused = true
        if (!hosted) {
          candidate?.remove()
          candidate = undefined
        } else if (candidate) candidate.inert = true
      }
      const data = await new Promise<Snapshot>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          readback = undefined
          reject(Error('核对记录超时'))
        }, 2000)
        readback = (rows) => {
          clearTimeout(timer)
          readback = undefined
          resolve(rows)
        }
        if (hosted) channel?.postMessage({ kind: 'readback', nonce, pause })
        else observer?.contentWindow?.postMessage({ kind: 'readback', nonce: monitor }, origin)
      })
      await writes
      if (closed || JSON.stringify(data) !== JSON.stringify(confirmed))
        throw Error('本机记录仍在变化，未切换版本')
      return { slot, data }
    }
    const handle = (event: MessageEvent, privateChannel = false) => {
      if (closed) return
      const now = performance.now()
      if (!running && now >= deadline) return fail('启动超时，已停止接收结果')
      if (now - windowStart > 1000) {
        burst = 0
        windowStart = now
      }
      if (++burst > 64) return fail('预览消息过多')
      const msg = event.data
      if (!validNonce(msg?.nonce) || typeof msg.kind !== 'string' || msg.kind.length > 20)
        return fail('收到异常的预览消息')
      if (privateChannel && msg.nonce !== nonce) return navigation()
      if (privateChannel && (msg.kind === 'snapshot' || msg.kind === 'readback')) {
        if (!validSnapshot(msg.data)) return fail('本机记录超限或不可读', 'STORAGE_ERROR')
        if (msg.kind === 'readback') readback?.(msg.data)
        else if (running) save(msg.data)
        else pending = msg.data
        return
      }
      if (observer && event.source === observer.contentWindow) {
        if (
          !['snapshot', 'seeded', 'readback'].includes(msg.kind) ||
          Object.keys(msg).length !== 3 ||
          !validSnapshot(msg.data)
        )
          return fail('本机记录超限或不可读', 'STORAGE_ERROR')
        const data = msg.data
        if (monitor && monitor !== msg.nonce) return navigation()
        if (msg.kind === 'readback') {
          if (readback) readback(data)
          return
        }
        if (!monitor || seeding) {
          if (!monitor && msg.kind !== 'snapshot') return navigation()
          monitor = msg.nonce
          if (store?.seed && !seeding) {
            if (data.length !== 0) return fail('复核来源已有数据')
            seeding = true
            observer.contentWindow!.postMessage(
              { kind: 'seed', nonce: monitor, data: confirmed },
              origin,
            )
            return
          }
          if (seeding && msg.kind !== 'seeded') return navigation()
          seeding = false
          if (JSON.stringify(data) !== JSON.stringify(confirmed))
            return fail('本机记录与副本不同，已暂停写入')
          openCandidate()
        } else if (msg.kind !== 'snapshot') return navigation()
        else if (running) save(data)
        else pending = data
        return
      }
      if (!candidate || Object.keys(msg).length !== 2) return fail('预览消息无效')
      if (msg.kind === 'hello' && !nonce) {
        nonce = msg.nonce
        if (hosted) {
          if (event.ports.length !== 1) return navigation()
          channel = event.ports[0]!
          channel.onmessage = (message) => handle(message, true)
          channel.postMessage({ kind: 'run', nonce, script, data: confirmed })
          window.removeEventListener('message', receive!)
        } else candidate.contentWindow!.postMessage({ kind: 'run', nonce, script }, origin)
      } else if (nonce !== msg.nonce) return fail('预览身份不匹配')
      else if (msg.kind === 'started' && !running) {
        if (
          (previous || store?.seed) &&
          pending &&
          JSON.stringify(pending) !== JSON.stringify(confirmed)
        )
          return fail('重跑改写了原记录，保留上次副本')
        healthyAt = now
        running = true
        candidate.inert = false
        update({
          phase: 'ready',
          message: fresh
            ? '空数据试跑 · 不写回原样本'
            : confirmed.length
              ? '本机记录已确认'
              : '仅在本机运行',
        })
        if (pending) save(pending)
      } else if (msg.kind === 'alive' && running) healthyAt = now
      else if (msg.kind === 'empty') fail('应用启动后没有内容', 'EMPTY_ROOT')
      else if (msg.kind === 'error') fail('应用运行异常，已关闭预览', 'START_ERROR')
      else fail('应用运行异常，已关闭预览')
    }
    receive = (event) => {
      if (!event.source || event.origin !== (hosted ? 'null' : origin)) return
      if (event.source !== observer?.contentWindow && event.source !== candidate?.contentWindow)
        return
      if (hosted && event.data?.kind !== 'hello') return
      handle(event)
    }
    window.addEventListener('message', receive)
    if (hosted) openCandidate()
    await held
    await writes
  }

  update({ phase: 'loading', message: '正在检查并载入应用' })
  if (!navigator.locks || !window.isSecureContext) fail('当前环境无法安全运行预览')
  else
    void navigator.locks
      .request(fresh ? crypto.randomUUID() : previewLock(item), { signal: waiting.signal }, mount)
      .catch(() =>
        fail(waiting.signal.aborted ? '另一标签页正在使用这份样本' : '无法验证样本或读取本机记录'),
      )
  return Object.assign(dispose, {
    snapshot: (pause = false) => snapshot(pause),
    active: () => running && !closed,
  })
}

/** A distinct host lets a validated iframe become visible without moving or reloading it. */
export function layer(
  area: HTMLElement,
  item: Sample,
  update: (next: State) => void,
  store: PreviewStore,
  hidden = false,
) {
  const host = document.createElement('div')
  host.className = 'mount'
  host.hidden = hidden
  area.append(host)
  const lease = preview(host, item, update, false, store)
  return Object.assign(
    () => {
      lease()
      host.remove()
    },
    {
      active: lease.active,
      snapshot: lease.snapshot,
      show(trial = false) {
        const app = host.querySelector('iframe:not([hidden])')
        if (app) app.setAttribute('title', trial ? '试用预览' : '应用预览')
        host.classList.toggle('trialPreview', trial)
        host.hidden = false
      },
    },
  )
}
