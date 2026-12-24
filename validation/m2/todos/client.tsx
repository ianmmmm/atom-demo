import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Action, View } from './domain.ts'

/** Render the isolated task list with no access to host credentials. */
function App({ port }: { port: MessagePort }) {
  const [view, set] = useState<View>()
  const [title, input] = useState('')
  const [filter, select] = useState('全部')
  const submitted = useRef(false)
  useEffect(() => {
    let previous: View['mode'] | undefined
    port.onmessage = ({ data: v }: { data: View }) => {
      if (!v.busy && submitted.current) {
        if (!v.error) input('')
        submitted.current = v.retry && v.error.includes('待确认')
      }
      if (previous && previous !== v.mode) {
        input('')
        select('全部')
      }
      previous = v.mode
      set(v)
    }
    return () => {
      port.onmessage = null
    }
  }, [port])
  if (!view) return <main>正在连接清单…</main>
  const {
    state: { items, revision },
    mode,
    busy,
    error,
    retry,
  } = view
  const done = items.filter((t) => t.done).length
  const send = (action: Action) => port.postMessage({ action })
  const locked = busy || retry
  /** Send an explicit operation without enabling form submission in the sandbox. */
  const addTask = (): void => {
    if (!title.trim() || locked || submitted.current) return
    submitted.current = true
    select('全部')
    send({ kind: 'add', title })
  }
  const shown = items.filter(
    (t) => filter === '全部' || (filter === '已完成' ? t.done : !t.done),
  )
  const today = new Date().toLocaleDateString('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  })
  return (
    <main>
      <div className="meta">
        {today}　/　
        {mode === 'history'
          ? 'V1 · 简洁版'
          : mode === 'trial'
            ? 'V3 · 试用版'
            : 'V2 · 当前版'}
      </div>
      <section className="heading">
        <h1>{mode === 'trial' ? '专注清单' : '我的待办'}</h1>
        <span>
          {done} / {items.length} 已完成
        </span>
      </section>
      <progress max={items.length || 1} value={done} />
      {error && (
        <aside role="alert">
          {error}{' '}
          {retry && (
            <button
              disabled={busy}
              onClick={() => port.postMessage({ retry: true })}
            >
              重试
            </button>
          )}
        </aside>
      )}
      <div className="composer" role="group" aria-label="新增待办">
        <input
          placeholder="添加一件想做的事"
          maxLength={100}
          aria-label="待办内容"
          value={title}
          disabled={locked}
          onChange={(e) => input(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.repeat)
              addTask()
          }}
        />
        <button
          type="button"
          onClick={addTask}
          className="primary"
          disabled={!title.trim() || locked}
        >
          ＋ 添加
        </button>
      </div>
      {mode !== 'history' && (
        <div className="filters">
          {['全部', '未完成', '已完成'].map((f) => (
            <button
              key={f}
              aria-pressed={filter === f}
              onClick={() => select(f)}
            >
              {f}
            </button>
          ))}
        </div>
      )}
      <ul>
        {shown.map((t) => (
          <li key={t.id}>
            <label>
              <input
                type="checkbox"
                checked={t.done}
                disabled={locked}
                onChange={() => send({ kind: 'toggle', id: t.id })}
              />
              <span>{t.title}</span>
            </label>
            <button
              className="claim"
              disabled={locked || t.claimed}
              onClick={() => send({ kind: 'claim', id: t.id })}
            >
              {t.claimed ? '我已领取' : '领取'}
            </button>
            <button
              className="remove"
              disabled={locked}
              aria-label={'删除 ' + t.title}
              onClick={() => send({ kind: 'delete', id: t.id })}
            >
              删除
            </button>
          </li>
        ))}
      </ul>
      {!shown.length && !error && !busy && (
        <div className="empty">
          <svg
            width="96"
            height="84"
            viewBox="0 0 96 84"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="47" cy="43" r="37" fill="#e1eae4" />
            <g
              transform="rotate(-9 46 40)"
              stroke="#296554"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <rect x="24" y="14" width="44" height="55" rx="6" fill="#fff" />
              <path d="M33 29l3 3 5-6m-8 16 3 3 5-6M47 29h11M47 42h11M34 55h20" />
            </g>
            <path
              d="M75 9v14m-7-7h14"
              stroke="#e88b46"
              strokeWidth="3"
              strokeLinecap="round"
            />
          </svg>
          <strong>{!items.length ? '清单还是空的' : '这里暂时没有任务'}</strong>
          {!items.length && <small>写下第一件小事，给今天一个开始。</small>}
        </div>
      )}
      <footer>
        仅供演示，请勿填写隐私信息 ·{' '}
        {mode === 'current' ? '云端记录' : '临时副本'} #{revision}
      </footer>
    </main>
  )
}
window.addEventListener('message', function start(e) {
  if (e.source !== window.parent || e.data !== 'start' || !e.ports[0]) return
  window.removeEventListener('message', start)
  createRoot(document.getElementById('root')!).render(<App port={e.ports[0]} />)
})
