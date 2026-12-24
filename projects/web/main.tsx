import { useState, useRef, useEffect, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import { Icon } from '../../web/Icon.tsx'
import plane from '../../web/plane.svg'
import { createTodo, revisions } from '../prompts.ts'
import {
  api,
  ApiError,
  timeline,
  problem,
  local,
  type History,
  type Session,
  type Receipt,
  type Entry,
  type Project,
} from './data.ts'
import { Reader } from './Reader.tsx'
import './studio.css'

const date = (value: string) =>
  new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
const tools: Record<string, string> = {
  select_runtime: '选择技术栈',
  read_project: '读取文件',
  write_files: '写入文件',
  check_project: '静态检查',
  finish: '结束任务',
}
const profiles: Record<string, string> = {
  'static-js-v1': 'JavaScript',
  'react-ts-v1': 'React + TS',
  'atom-react-node-v1': 'React + Node.js',
}
const outcomes: Record<string, string> = {
  waiting: '需要补充',
  unsupported: '暂不支持',
  failed: '执行失败',
  stopped: '任务已停止',
  cancelled: '已取消',
  interrupted: '执行中断',
}
function Logo() {
  return (
    <svg className="logo" aria-hidden="true" viewBox="0 0 36 36">
      <path fill="#254fe3" d="M1 13.5 35 4 20.5 33 14 20 8 23l2.1-6Z" />
      <path fill="#759aff" d="M1 13.5 35 4 10 17Z" />
      <path fill="white" d="M10 17 35 4 14 20 8 23Z" />
      <path fill="#173799" d="M8 23 14 20 15 22Z" />
    </svg>
  )
}

function Message({
  entry,
  selected,
  open,
  retry,
  sample,
}: {
  entry: Entry
  selected?: string | null
  open: (id: string) => void
  retry?: () => void
  sample: boolean
}) {
  const p = entry.payload
  const card = p.snapshot
  if (p.kind !== 'result')
    return <div className="user">{p.kind === 'retry' ? '重试上次任务' : p.text}</div>
  return (
    <article>
      <div className="author">
        <Logo />
        {sample ? '样本回放' : 'Atom'}
        <time>{date(entry.created)}</time>
      </div>
      <p>
        {card ? '已保存草稿，静态检查通过。' : (p.message ?? outcomes[p.state!] ?? '任务结束')}
        {p.state === 'failed' && <small> · {p.reason}</small>}
      </p>
      {!!p.tools?.length && (
        <details className="steps">
          <summary>
            <Icon name="right" />
            执行摘要 · {p.turns} 轮
          </summary>
          <ol>
            {p.tools.map((t) => (
              <li key={t.turn}>{tools[t.tool] ?? t.tool}</li>
            ))}
          </ol>
        </details>
      )}
      {card && (
        <button className="card" aria-pressed={card.id === selected} onClick={() => open(card.id)}>
          <Icon name="code" />
          <span>
            <strong>草稿 {card.revision}</strong>
            <small>
              {profiles[card.profile]} · {card.changes.length} 个文件变更
            </small>
          </span>
          <Icon name="right" />
        </button>
      )}
      {retry && (
        <button className="link" onClick={retry}>
          重新尝试
        </button>
      )}
    </article>
  )
}

function welcome(session: Session) {
  if (!session.generation) return '生成暂未开放，可从最近项目查看已保存的源码。'
  return session.sample
    ? '从待办清单开始，体验修改、对比和重开。'
    : '描述你的想法，Atom 会为你生成一份工程草稿。'
}

/** A tab retains only the unsent text and request locator. The server owns all history and draft IDs. */
function Workspace({ session, id }: { session: Session; id: string }) {
  const [list, setList] = useState<Project[]>([])
  const [history, setHistory] = useState<History>()
  const [text, type] = useState(
    () => local('text' + id) || (!id && session.sample ? createTodo : ''),
  )
  const [posting, busy] = useState(false)
  const [problemText, warn] = useState('')
  const [offline, lost] = useState('')
  const [unknown, pending] = useState(() => local('pending' + id))
  const [pin, select] = useState<string>()
  const [code, show] = useState(false)
  const [notice, inform] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const cache = useRef<History>(undefined)
  const clock = useRef(0)
  const alive = useRef(true)
  const active = history?.active
  const waiting = active?.state === 'waiting'
  const latest = history?.project.latest
  const chosen = pin ?? latest
  const old = !!pin && pin !== latest
  const events = history?.events ?? []
  const title = events.find((e) => e.payload.kind === 'user')?.payload.text
  const sample = session.sample
  const loading = !!id && !history
  const refresh = useCallback(async () => {
    const tick = ++clock.current
    try {
      if (!id) {
        const items = await api<Project[]>('projects')
        if (alive.current && clock.current === tick) setList(items)
      } else {
        const next = await timeline(id, cache.current)
        if (!alive.current || clock.current !== tick) return
        const previous = cache.current
        if (
          previous?.project.latest &&
          next.project.latest !== previous.project.latest &&
          local('text' + id)
        ) {
          select((prev) => prev ?? previous.project.latest!)
          inform('有新草稿，输入已保留。请查看最新稿后再发送。')
        }
        cache.current = next
        setHistory(next)
      }
      if (alive.current && clock.current === tick) lost('')
    } catch (error) {
      if (alive.current && clock.current === tick) lost(problem(error))
    }
  }, [id])
  const received = useCallback(
    (r: Receipt) => {
      local('pending' + id, '')
      local('text' + id, '')
      if (!alive.current) return
      pending('')
      type('')
      warn('')
      if (!id) location.hash = r.projectId
      else void refresh()
    },
    [id, refresh],
  )
  const recover = useCallback(
    async (request: string) => {
      try {
        received(await api<Receipt>('requests/' + request))
      } catch (error) {
        if (!alive.current) return
        if (error instanceof ApiError && error.code === 'NOT_FOUND') {
          warn('未查到提交记录，请确认输入后重新发送。')
          pending('')
          local('pending' + id, '')
        } else warn('尚未确认提交结果。请查询原请求，避免重复生成。')
      }
    },
    [id, received],
  )
  useEffect(() => {
    alive.current = true
    void refresh()
    const request = local('pending' + id)
    if (request) void recover(request)
    const focus = () => void refresh()
    window.addEventListener('focus', focus)
    return () => {
      alive.current = false
      window.removeEventListener('focus', focus)
    }
  }, [id, refresh, recover])
  useEffect(() => {
    if (!id) return
    let stopped = false
    const delay = active && !waiting ? 1300 : 9000
    async function poll() {
      if (!document.hidden) await refresh()
      if (!stopped) timer = setTimeout(poll, delay)
    }
    let timer = setTimeout(poll, delay)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [id, active?.runId, waiting, refresh])
  useEffect(() => {
    if (log.current && !code) log.current.scrollTop = log.current.scrollHeight
  }, [events.length, code])
  function edit(value: string) {
    type(value)
    local('text' + id, /(?:sk-|bearer\s|password|token\s*[:=]|密钥|密码)/i.test(value) ? '' : value)
  }
  async function submit(retryOf?: string) {
    if (
      posting ||
      unknown ||
      (!text.trim() && !retryOf) ||
      old ||
      loading ||
      offline ||
      !session.generation ||
      (active && !waiting)
    )
      return
    const requestId = crypto.randomUUID()
    const base = {
      requestId,
      projectId: id || null,
      baseId: latest ?? null,
      revision: history?.project.revision ?? 0,
    }
    const action = retryOf
      ? { retryOf }
      : waiting
        ? { replyTo: active!.runId, answer: text.trim() }
        : { goal: text.trim() }
    busy(true)
    warn('')
    inform('')
    select(undefined)
    show(false)
    local('pending' + id, requestId)
    pending(requestId)
    try {
      const r = await api<Receipt>('requests', { ...base, ...action }, session.csrf)
      received(r)
    } catch (e) {
      if (e instanceof ApiError && e.code !== 'UNAVAILABLE') {
        local('pending' + id, '')
        pending('')
        warn(problem(e))
        void refresh()
      } else await recover(requestId)
    } finally {
      busy(false)
    }
  }
  async function cancel() {
    if (!active || posting) return
    busy(true)
    warn('')
    try {
      await api('runs/' + active.runId + '/cancel', {}, session.csrf)
      await refresh()
    } catch (e) {
      warn(problem(e))
    } finally {
      busy(false)
    }
  }
  function back() {
    select(undefined)
    inform('')
  }
  const modified = new Map<string, boolean>()
  for (const event of events) {
    const card = event.payload.snapshot
    if (card && card.revision > 1)
      for (const c of card.changes) modified.set(c.path, !modified.get(c.path))
  }
  const suggestions = sample
    ? latest
      ? [
          revisions[modified.get('client/App.tsx') ? 2 : 0]!,
          revisions[modified.get('client/app.css') ? 3 : 1]!,
        ]
      : [createTodo]
    : []
  const disabled = !session.generation || posting || loading || !!offline || !!unknown
  const composer = (
    <div className="compose">
      {(offline || problemText || notice) && (
        <div className="warning" role="status">
          {offline || problemText || notice}
          {offline ? (
            <button onClick={() => void refresh()}>重连</button>
          ) : unknown && !posting ? (
            <button onClick={() => void recover(unknown)}>查询结果</button>
          ) : null}
        </div>
      )}
      {old && (
        <button className="restore" onClick={back}>
          正在查看历史草稿 · 回到最新稿继续修改
        </button>
      )}
      {!old && !active && suggestions.length > 0 && (
        <div className="suggestions">
          {suggestions.map((s) => (
            <button key={s} disabled={disabled} onClick={() => edit(s)}>
              {s === createTodo ? '填入待办清单示例' : s}
            </button>
          ))}
        </div>
      )}
      <div className="box">
        <textarea
          aria-label={waiting ? '补充回答' : id ? '继续对话' : '应用需求'}
          maxLength={4096}
          value={text}
          placeholder={
            waiting
              ? '回答上面的问题…'
              : sample
                ? latest
                  ? '选择上方修改示例…'
                  : createTodo
                : id
                  ? '想改进哪些地方？'
                  : '描述你的应用，可以指定技术栈…'
          }
          disabled={posting || !!unknown}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <div className="sendbar">
          <small>
            {active && !waiting
              ? '正在处理，可先写下一条需求'
              : waiting
                ? '等待你的补充'
                : old
                  ? '历史草稿只读'
                  : sample
                    ? '固定样本 · 不调用模型'
                    : 'Enter 发送 · Shift + Enter 换行'}
          </small>
          {waiting && (
            <button className="link" onClick={() => void cancel()}>
              取消
            </button>
          )}
          {active && !waiting ? (
            <button aria-label="停止任务" className="send" onClick={() => void cancel()}>
              <Icon name="stop" />
            </button>
          ) : (
            <button
              aria-label="发送"
              disabled={disabled || old || !text.trim()}
              onClick={() => void submit()}
              className="send"
            >
              <Icon name="arrow" />
            </button>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <>
      <header>
        <a href="#new" className="brand">
          <Logo />
          Atom
        </a>
        {id && (
          <>
            <span className="slash">/</span>
            <span className="title">{title || '工程工作台'}</span>
          </>
        )}
        <span className="cloud">
          <Icon name="cloud" />
          {sample ? '样本工作台' : '工程工作台'}
        </span>
        {id && <a href="#new">我的项目</a>}
      </header>
      {!id ? (
        <main className="home">
          <section>
            <img alt="" src={plane} />
            <h1>{sample ? '体验一次应用迭代' : '想做一个什么应用？'}</h1>
            <p>{welcome(session)}</p>
            {session.generation && composer}
            <p className="hint">对话与源码保存在云端，仅当前浏览器可访问。草稿暂不支持运行。</p>
            {!session.generation && offline && <p role="alert">{offline}</p>}
            {!!list.length && (
              <div className="recent">
                <h2>最近项目</h2>
                {list.map((p) => (
                  <a key={p.id} href={'#' + p.id}>
                    <Icon name="code" />
                    <strong>{p.title}</strong>
                    <small>{p.revision ? '草稿 ' + p.revision : '暂无草稿'}</small>
                    <time>{date(p.updated!)}</time>
                  </a>
                ))}
              </div>
            )}
          </section>
        </main>
      ) : (
        <>
          <div className="mobile">
            <button onClick={() => show(false)} aria-pressed={!code}>
              对话
            </button>
            <button onClick={() => show(true)} aria-pressed={code}>
              代码
            </button>
          </div>
          <main className={'desk ' + (code ? 'show-code' : '')}>
            <aside>
              <div className="section-title">
                <strong>项目对话</strong>
                <button aria-label="刷新对话" onClick={() => void refresh()}>
                  <Icon name="refresh" />
                </button>
              </div>
              <div className="log" ref={log}>
                {loading && <p>正在读取对话…</p>}
                {events.map((entry, i) => (
                  <Message
                    key={entry.id}
                    entry={entry}
                    selected={chosen}
                    sample={sample}
                    open={(snapshot) => {
                      select(snapshot === latest ? undefined : snapshot)
                      show(true)
                    }}
                    retry={
                      i === events.length - 1 &&
                      !active &&
                      !old &&
                      !disabled &&
                      !text &&
                      ['failed', 'cancelled', 'interrupted', 'stopped'].includes(
                        entry.payload.state ?? '',
                      )
                        ? () => void submit(entry.run)
                        : undefined
                    }
                  />
                ))}
                {active && !waiting && (
                  <div role="status" className="working">
                    <Logo />
                    {sample ? '正在处理样本…' : 'Agent 正在处理…'}
                  </div>
                )}
              </div>
              {composer}
            </aside>
            <section className="scene">
              {chosen ? (
                <Reader key={chosen} project={id} id={chosen} latest={!old} back={back} />
              ) : (
                <div className="empty">
                  <Icon name="code" />
                  <strong>{active && !waiting ? '正在准备草稿' : '暂无草稿'}</strong>
                  <p>静态检查通过后，这里会显示工程文件。</p>
                </div>
              )}
            </section>
          </main>
        </>
      )}
    </>
  )
}

const current = () => (/^#[a-f0-9-]{36}$/.test(location.hash) ? location.hash.slice(1) : '')
function App() {
  const [session, init] = useState<Session>()
  const [error, setError] = useState('')
  const [id, navigate] = useState(current)
  useEffect(() => {
    const load = () => api<Session>('session', {})
    const connect = async () =>
      init(await (navigator.locks ? navigator.locks.request('atom-session', load) : load()))
    void connect().catch((e) => setError(problem(e)))
    const go = () => navigate(current())
    window.addEventListener('hashchange', go)
    return () => window.removeEventListener('hashchange', go)
  }, [])
  if (!session)
    return (
      <div className="empty" role="status">
        {error || '正在连接工作台…'}
        {error && <button onClick={() => location.reload()}>重新连接</button>}
      </div>
    )
  return <Workspace session={session} key={id} id={id} />
}
createRoot(document.getElementById('root')!).render(<App />)
