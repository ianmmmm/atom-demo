import { useState, useRef, useEffect, useCallback } from 'react'
import { createRoot } from 'react-dom/client'
import { Icon } from '../../web/Icon.tsx'
import plane from '../../web/plane.svg'
import { createTodo, revisions, createBook, bookRevisions } from '../prompts.ts'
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
const importLabels = {
  DEPENDENCY_MANIFEST: 'package.json 需要包含有效的 dependencies 对象',
  DEPENDENCY_VERSION: '依赖版本只支持完整版本号或带 ^、~ 的版本范围',
  DEPENDENCY_LIMIT: '依赖清单超过 4 KiB 或包数量超过 8 个',
  PACKAGE: '当前环境不支持该依赖',
  MISSING_ENTRY: '缺少当前运行环境要求的入口文件',
  MISSING_FILE: '找不到引用的文件',
  EXTENSION: '本地引用缺少文件扩展名',
  CSS_RESOURCE: '样式表不支持 @import 或 url()',
  FORBIDDEN_IMPORT: '该引用方式或路径不在允许范围内',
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
  interrupted: '执行中断，未自动重试。已发出的模型请求可能计费。',
}
const origins = { sample: '样本回放', cloud: '云端模型', platform: '平台检查' }
const failures: Record<string, string> = {
  STACK_CONFLICT: '模型选择与项目或指定技术栈冲突，已阻止执行。',
  NOT_APPROVED: '操作员未通过本次源码审核。',
  PREVIEW_BUSY: '内置数据接口繁忙，请稍后重试。',
  RUNNER: '全栈执行器暂不可用，请稍后重试。',
  REPLAY_MISMATCH: '任务恢复时上下文已变化，已停止自动执行。',
  UPSTREAM_HTTP: '模型服务未返回有效响应，请稍后重试。',
  UPSTREAM_UNKNOWN: '模型连接中断，请稍后重试。',
  OUTPUT_LIMIT: '模型输出不完整，建议拆分需求后再试。',
  CONTEXT_HISTORY: '本次修改超出上下文容量，建议减少一次修改的文件数。',
  CREDENTIAL: '检测到疑似凭据，已阻止提交。',
  IMPORT_DENIED: '文件引用检查未通过，请查看执行摘要。',
  MISSING_ENTRY: '生成的代码缺少必需的入口文件，请重新尝试。',
  FINISH: '模型提交的结束参数不符合要求。',
  expired: '任务超时，请拆分需求后再试。',
  no_progress: '连续操作没有进展，任务已停止。',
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
  version,
  currentVersion,
  open,
  retry,
}: {
  entry: Entry
  version?: number
  currentVersion?: number
  selected?: string | null
  open: (id: string) => void
  retry?: () => void
}) {
  const p = entry.payload
  const card = p.snapshot
  if (p.kind !== 'result')
    return <div className="user">{p.kind === 'retry' ? '重试上次任务' : p.text}</div>
  return (
    <article>
      <div className="author">
        <Logo />
        {p.origin ? origins[p.origin] : 'Atom'}
        <time>{date(entry.created)}</time>
      </div>
      <p>
        {p.version
          ? p.message
          : card
            ? p.managed
              ? '草稿已保存，数据将自动同步到云端。'
              : p.built
                ? '构建通过，草稿已保存。'
                : '已保存草稿，静态检查通过。'
            : (p.message ?? outcomes[p.state!] ?? '任务结束')}
        {p.state === 'failed' && <small> · {failures[p.reason!] ?? p.reason} 未保存新草稿。</small>}
      </p>
      {!!p.turns && (
        <details className="steps">
          <summary>
            <Icon name="right" />
            执行摘要 · {p.turns} 轮
            {p.elapsedMs != null && ' · ' + (p.elapsedMs / 1000).toFixed(1) + ' 秒'}
          </summary>
          <ol>
            {Array.from({ length: p.turns }, (_, index) => {
              const turn = index + 1
              const step = p.tools?.find((t) => t.turn === turn)
              const tool = step?.tool
              const issue = step?.diagnostic
              const correction = p.corrections?.find((c) => c.turn === turn)
              return (
                <li key={turn}>
                  {tool
                    ? tool === 'select_runtime' && card
                      ? '选择技术栈 · ' + profiles[card.profile]
                      : p.built && tool === 'check_project'
                        ? p.managed
                          ? '构建前端并验证内置数据接口'
                          : '检查源码与云端构建'
                        : (tools[tool] ?? tool)
                    : correction
                      ? '请求模型纠正输出 · ' + correction.issue
                      : '未完成工具调用'}
                  {step?.code && (
                    <div className="step-error">
                      {issue ? (
                        <>
                          {importLabels[issue.kind]}
                          {issue.specifier && <code> {issue.specifier}</code>}
                          <div>
                            {issue.path}
                            {issue.line && issue.column
                              ? ` · 第 ${issue.line} 行，第 ${issue.column} 列`
                              : null}
                          </div>
                        </>
                      ) : (
                        (failures[step.code] ?? step.code)
                      )}
                      {step.repairRequested && <div>本次未写入，已请求模型修复</div>}
                      {correction?.issue === 'FINISH' && (
                        <div>已保留检查结果，请求模型纠正提交参数</div>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
          {card?.bytes != null && (
            <small>工程源码共 {card.bytes.toLocaleString('zh-CN')} 字节</small>
          )}
        </details>
      )}
      {card && (
        <button className="card" aria-pressed={card.id === selected} onClick={() => open(card.id)}>
          <Icon name="code" />
          <span>
            <strong>
              {version
                ? 'V' + version + (version === currentVersion ? ' · 当前版本' : ' · 历史版本')
                : '草稿 ' + card.revision}
            </strong>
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
  if (session.browserId && !session.generation)
    return '当前浏览器尚未开通自动生成。配置完成后请刷新。'
  if (session.generation && (session.unified || session.browserId)) return null
  if (session.collections)
    return '创建一个单集合应用，字段和操作由模型设计。提交后需操作员接入模型并审核源码。请使用测试数据。'
  if (session.dynamic)
    return '用 React 和 Node.js 创建清单应用。提交后需操作员在 15 分钟内接入模型并审核源码。请只使用测试数据。'
  if (session.versions) return '选择示例，试用后采用。你可以继续修改，也可以恢复历史版本。'
  if (session.preview) return '选择待办或书单，试用第一版，再通过对话添加统计。'
  if (!session.generation) return '生成暂未开放，可从最近项目查看已保存的源码。'
  return session.sample
    ? '从待办清单开始，体验修改、对比和重开。'
    : '发送后，云端模型会根据需求和相关源码生成草稿。请勿输入密钥或敏感信息。'
}

/** A tab retains only the unsent text and request locator. The server owns all history and draft IDs. */
function Workspace({ session, id }: { session: Session; id: string }) {
  const [list, setList] = useState<Project[]>([])
  const [history, setHistory] = useState<History>()
  const selected = history?.active?.profile
  const full = history?.project.target === 'fullstack' || selected === 'atom-react-node-v1'
  const introduction = welcome(session)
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
  const versions = new Map<string, number>()
  for (const { payload } of events)
    if (payload.version && payload.target) versions.set(payload.target, payload.version)
  const currentVersion = Math.max(0, ...versions.values())
  const title = events.find((e) => e.payload.kind === 'user')?.payload.text
  const sample = session.sample
  const [preview, setPreview] = useState(!!session.preview)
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
  const pendingHome = !id && list.some((p) => p.state === 'running')
  useEffect(() => {
    if (!id && !pendingHome) return
    let stopped = false
    const delay = pendingHome || (active && !waiting) ? 1300 : 9000
    async function poll() {
      if (!document.hidden) await refresh()
      if (!stopped) timer = setTimeout(poll, delay)
    }
    let timer = setTimeout(poll, delay)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [id, active?.runId, waiting, refresh, pendingHome])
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
      ...(session.unified && !id ? { target: 'auto' } : {}),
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
  const counted = modified.get('client/App.tsx')
  const suggestions = session.unified
    ? id
      ? []
      : ['做一个可暂停和重置的计时器。', '做一份库存清单，商品名称和库存数量需要保存在云端。']
    : session.browserId
      ? latest
        ? []
        : ['做一个 React 专注计时器，支持开始、暂停、重置和自定义时长。']
      : session.collections
        ? [
            latest
              ? '保留商品和全部原有功能，为商品新增可编辑的货架位置字段，默认值为空字符串，每行都可修改并保存。'
              : '使用 React + TypeScript + Node.js 开发小型库存台账，可以录入商品名称和初始数量，每行都有入库加一和出库减一，库存不能为负。显示库存总量。请用简洁的浅色界面。',
          ]
        : session.dynamic
          ? [
              latest
                ? '保留现有添加、勾选和未完成筛选。在进度条旁显示完成百分比，增加「已完成」筛选，保留现有数据和样式。'
                : '使用 React + TypeScript + Node.js 做一个周末心愿清单，支持添加心愿、勾选完成和筛选未完成。用简洁的暖色卡片和余量统计。',
            ]
          : session.preview
            ? latest
              ? [title === createBook ? bookRevisions[counted ? 1 : 0] : revisions[counted ? 2 : 0]]
              : [createTodo, createBook]
            : sample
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
              {s === createTodo ? '填入待办清单示例' : s === createBook ? '填入阅读书单示例' : s}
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
                  : '输入你的想法…'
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
              ? null
              : waiting
                ? '等待你的补充'
                : old
                  ? '查看历史 · 回到最新后继续对话'
                  : sample
                    ? '固定样本 · 不调用模型'
                    : session.generation
                      ? session.dynamic && !session.unified
                        ? '需操作员接入 · 提交不自动计费'
                        : '云端模型 · 发送可能计费'
                      : '当前仅可查看草稿'}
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
          {selected && session.unified ? profiles[selected] : sample ? '样本工作台' : '工程工作台'}
        </span>
        {id && <a href="#new">我的项目</a>}
      </header>
      {!id ? (
        <main className="home">
          <section>
            <img alt="" src={plane} />
            <h1>{sample ? '体验一次应用迭代' : '想做一个什么应用？'}</h1>
            {introduction && <p>{introduction}</p>}
            {session.generation && composer}
            {session.browserId && !session.generation && (
              <p>
                本浏览器授权标识{' '}
                <code style={{ overflowWrap: 'anywhere' }}>{session.browserId}</code>
              </p>
            )}
            {!session.generation && offline && <p role="alert">{offline}</p>}
            {!!list.length && (
              <div className="recent">
                <h2>最近项目</h2>
                {list.map((p) => (
                  <a key={p.id} href={'#' + p.id}>
                    <Icon name="code" />
                    <strong>{p.title}</strong>
                    <small>
                      {p.state === 'running'
                        ? p.phase === 'review'
                          ? '待审核'
                          : '后台生成中'
                        : p.state && outcomes[p.state]
                          ? p.state === 'interrupted'
                            ? '执行中断'
                            : outcomes[p.state]
                          : p.revision
                            ? '草稿 ' + p.revision
                            : '暂无草稿'}
                    </small>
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
              {session.preview ? '应用' : '代码'}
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
                    version={versions.get(entry.payload.snapshot?.id ?? '')}
                    currentVersion={currentVersion}
                    open={(snapshot) => {
                      if (session.preview) setPreview(true)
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
                    {session.unified && active.phase === 'review' ? (
                      <span className="pending-review">
                        <strong>React + Node.js</strong> · 等待操作员审核源码
                        {active.deadline && ' · 截止 ' + date(active.deadline)}
                        <br />
                        请将任务编号交给操作员，审核通过后自动继续。
                        <br />
                        <code>{active.runId}</code>
                      </span>
                    ) : session.browserId ? (
                      <span>
                        {active.turn ? '第 ' + active.turn + ' 轮 · ' : ''}
                        {
                          (
                            {
                              model: '正在请求模型',
                              correcting: '正在纠正模型输出',
                              managed: '正在验证内置数据接口并构建预览',
                              build: full ? '正在构建并验证接口' : '正在构建预览',
                              recover: '正在恢复任务',
                              queued: '等待后台执行',
                              ...tools,
                            } as Record<string, string>
                          )[active.phase ?? 'queued']
                        }
                      </span>
                    ) : session.dynamic ? (
                      <span style={{ overflowWrap: 'anywhere' }}>
                        任务进行中，需操作员接入并审核
                        <br />
                        <code>{active.runId}</code>
                      </span>
                    ) : sample ? (
                      '正在处理样本…'
                    ) : (
                      'Agent 正在处理…'
                    )}
                  </div>
                )}
              </div>
              {composer}
            </aside>
            <section className="scene">
              {chosen ? (
                <Reader
                  key={chosen + ':' + currentVersion}
                  trial={
                    session.preview
                      ? {
                          csrf: session.csrf,
                          active: preview,
                          change: setPreview,
                          controls: session.versions
                            ? {
                                version: versions.get(chosen),
                                head: currentVersion,
                                disabled: !!active || posting || !!unknown,
                                changed: async () => {
                                  select(undefined)
                                  inform('')
                                  await refresh()
                                },
                              }
                            : undefined,
                        }
                      : undefined
                  }
                  project={id}
                  id={chosen}
                  latest={!old}
                  back={back}
                />
              ) : (
                <div className="empty">
                  <Icon name="code" />
                  <strong>
                    {active?.phase === 'review'
                      ? '等待源码审核'
                      : active && !waiting
                        ? '正在准备草稿'
                        : '暂无草稿'}
                  </strong>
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
