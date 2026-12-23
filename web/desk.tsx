import { hosted } from './runtime.ts'
import { optionsFor } from '../shared/edits.ts'
import { useEffect, useRef, useState, useReducer, type KeyboardEvent } from 'react'
import { examples, exampleFor } from '../shared/replay.ts'
import {
  feedbackTarget,
  type FeedbackTarget,
  current,
  pointer,
  type Project,
  startT1,
} from './projects.ts'
import {
  availability,
  replay,
  interactive,
  issueText,
  type Submission,
  type RunStatus,
} from './runs.ts'
import { pendingKey, Studio } from './studio.ts'
import { Icon } from './Icon.tsx'
import { ModelDebug } from './ModelDebug.tsx'
import { CodeReader } from './CodeReader.tsx'
import plane from './plane.svg'
import './desk.css'

type Route = { task: Submission; resume?: boolean; project?: Project }
function Mark() {
  return (
    <svg className="atomMark" aria-hidden="true" viewBox="0 0 36 32">
      <path d="M1 12 35 1 23 31l-6-12-7 4 2-7Z" fill="#244fe2" />
      <path d="M1 12 35 1 12 16Z" fill="#82a1ff" />
      <path d="M10 23 12 16 35 1 17 19Z" fill="white" />
    </svg>
  )
}
const sampleIcons = { split1: 'calc', todo1: 'list', todo3: 'doc', quiz1: 'quiz' } as const
const mode = replay ? '离线样本' : '云端生成'
const fresh = (task: Submission): Submission => ({
  ...task,
  requestId: crypto.randomUUID(),
  runId: undefined,
  started: Date.now(),
})
function shortcut(e: KeyboardEvent<HTMLTextAreaElement>, send: () => void) {
  if (
    e.key === 'Enter' &&
    (e.ctrlKey || e.metaKey) &&
    !e.nativeEvent.isComposing &&
    e.keyCode !== 229 &&
    !e.repeat
  ) {
    e.preventDefault()
    send()
  }
}

/** Restore the local pointer or an unfinished request without resubmitting the prompt. */
export function Desk() {
  const [saved, setSaved] = useState<Project>()
  const [route, setRoute] = useState<Route>()
  const [goal, setGoal] = useState('')
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [access, setAccess] = useState<
    Awaited<ReturnType<typeof availability>> | 'checking' | 'offline'
  >(replay ? 'ready' : 'checking')
  const [check, setCheck] = useState(0)
  useEffect(() => {
    if (replay || route || !loaded) return
    const controller = new AbortController()
    setAccess('checking')
    void availability(controller.signal)
      .then((state) => {
        if (!controller.signal.aborted) setAccess(state)
      })
      .catch(() => {
        if (!controller.signal.aborted) setAccess('offline')
      })
    return () => controller.abort()
  }, [loaded, route, check])
  const canStart = access === 'ready'
  const blocked = access !== 'checking' && !canStart
  useEffect(() => {
    if (!replay)
      document.title = blocked ? 'Atom · 仅查看作品' : canStart ? 'Atom · 云端体验' : 'Atom'
  }, [canStart, blocked])
  const gate = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    let live = true
    const load = async () => {
      try {
        let p = await current()
        const latest = interactive && (location.hash === '#latest' || (hosted && !location.hash))
        if (latest && !p) {
          const state = await availability(AbortSignal.timeout(6000))
          if (state !== 'ready' && !(hosted && state === 'closed')) throw Error('无法连接工作台')
          p = await startT1()
        }
        if (!live) return
        setSaved(p)
        const text = sessionStorage.getItem(pendingKey)
        const task: Submission | undefined = text ? JSON.parse(text) : undefined
        if (
          p &&
          (latest ||
            location.hash === '#work/' + p.item.id ||
            (task?.requestId === p.submission.requestId &&
              location.hash === '#run/' + task?.requestId))
        ) {
          sessionStorage.removeItem(pendingKey)
          setRoute({ project: p, task: p.submission })
        } else if (task && location.hash === '#run/' + task.requestId)
          setRoute({ task, resume: true })
        else if (location.hash.startsWith('#run/')) setError('本页没有可恢复的任务，未重新发送。')
      } catch {
        if (live) setError('无法读取本机作品，已暂停替换。请检查浏览器存储权限。')
      } finally {
        if (live) setLoaded(true)
      }
    }
    void load()
    const navigate = () => location.reload()
    window.addEventListener('popstate', navigate)
    return () => {
      live = false
      window.removeEventListener('popstate', navigate)
    }
  }, [])
  function go(next: Route) {
    if (gate.current) return
    gate.current = true
    history.pushState(
      null,
      '',
      next.project ? '#work/' + next.project.item.id : '#run/' + next.task.requestId,
    )
    setRoute(next)
    queueMicrotask(() => {
      gate.current = false
    })
  }
  async function home(keep: string, restore = false) {
    if (!replay) setAccess('checking')
    setGoal(keep)
    setError('')
    history.replaceState(null, '', location.pathname)
    setRoute(undefined)
    setLoaded(false)
    try {
      const p = await current()
      setSaved(p)
      if (p && restore) go({ task: p.submission, project: p })
    } catch {
      setError('本机作品暂不可读，原记录已保留。')
    } finally {
      setLoaded(true)
    }
  }
  const submit = () => {
    if (!goal.trim() || !loaded || !canStart) return
    const title = exampleFor(goal)?.title ?? goal.trim().slice(0, 22)
    go({
      task: {
        requestId: crypto.randomUUID(),
        goal: goal.trim(),
        expected: pointer(saved),
        title,
        started: Date.now(),
      },
    })
  }
  const choose = (value: string) => {
    if (goal.trim() && goal !== value && !confirm('替换当前输入的需求？')) return
    setGoal(value)
    input.current?.focus()
  }
  const restoreT1 = async () => {
    if (!loaded || !canStart || gate.current) return
    if (saved && !confirm('用 T1 分账器 V1 替换本机当前作品？当前作品的修改和应用记录将被清除。'))
      return
    setLoaded(false)
    try {
      const p = await startT1(saved)
      go({ task: p.submission, project: p })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'T1 模板无法打开，已保留原作。')
    } finally {
      setLoaded(true)
    }
  }
  if (route) return <Workspace key={route.task.requestId} route={route} go={go} home={home} />
  return (
    <div className="createPage">
      <div className="topbar">
        <div className="logo">
          <Mark />
          Atom
        </div>
        {interactive && !hosted && <ModelDebug />}
        <span className="mode">
          <Icon name="safety" />
          {replay
            ? '离线体验 · 未连接模型'
            : canStart
              ? '云端体验'
              : blocked
                ? '仅查看作品'
                : '正在检查入口'}
        </span>
      </div>
      <div className="createContent">
        <img src={plane} alt="" className="airplane" />
        <h1>{blocked ? '查看本机作品' : '想做个什么应用？'}</h1>
        <p>
          {access === 'closed'
            ? hosted
              ? '模型尚未配置，仍可运行已有作品。'
              : '这个窗口已关闭生成。请在“云端体验”窗口创建新应用。'
            : access === 'window'
              ? '请使用启动服务时自动打开的独立浏览器。'
              : access === 'limited'
                ? '剩余请求不足以交付新应用。已保存的作品仍可打开。'
                : access === 'offline'
                  ? '无法连接工作台服务，已暂停生成。'
                  : replay
                    ? '从一个样本开始，看看应用如何启动，再亲手试一试。'
                    : '说说你的想法，Atom 会帮你做出可以直接试用的网页。'}
        </p>
        <div className="promptBox">
          <textarea
            autoFocus
            disabled={blocked}
            aria-label="应用需求"
            maxLength={4096}
            placeholder={
              blocked
                ? '未开启生成，请从下方打开已保存的作品。'
                : '比如，做一个朋友聚餐用的 AA 分账器…'
            }
            ref={input}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => shortcut(e, submit)}
          />
          <div className="promptTools">
            <span>
              <Icon name={replay ? 'doc' : 'cloud'} />
              {blocked ? '生成不可用' : mode + ' · 最多 6 轮'}
            </span>
            <kbd>⌘ / Ctrl + Enter</kbd>
            <button
              className="primary"
              disabled={!loaded || !canStart || !goal.trim()}
              onClick={submit}
            >
              {replay ? '运行样本' : '生成应用'}
              <Icon name="arrow" />
            </button>
          </div>
        </div>
        {!blocked && (
          <div className="examples">
            {examples.map((x) => (
              <button key={x.id} onClick={() => choose(x.goal)}>
                <Icon name={sampleIcons[x.id]} />
                {x.title}
              </button>
            ))}
          </div>
        )}
        {(access === 'limited' || access === 'offline') && (
          <button onClick={() => setCheck((n) => n + 1)}>重新检查</button>
        )}
        <p className="hint">
          <Icon name="safety" />
          {blocked
            ? '没有发送模型请求。'
            : replay
              ? '仅回放所选样本，不会按文字生成新代码。请勿输入敏感资料。'
              : '提交后会调用云端模型，可能产生费用。格式异常时最多自动纠正一次，计入总轮数。请勿输入敏感资料。'}
        </p>
        {error && <p role="alert">{error}</p>}
        {interactive && canStart && (
          <button className="lastWork" disabled={!loaded} onClick={() => void restoreT1()}>
            <Icon name="calc" />从 T1 分账器开始<small>本机模板 · 不调用模型</small>
          </button>
        )}
        {loaded && saved && (
          <button
            className="lastWork"
            onClick={() => go({ project: saved, task: saved.submission })}
          >
            <Icon name="screen" />
            <span>继续上次作品</span>
            <b>{saved.item.title}</b>
            <Icon name="right" />
          </button>
        )}
      </div>
    </div>
  )
}

const tools: Record<string, string> = {
  read_context: '读取上下文',
  write_candidate: '写入草稿',
  check_candidate: '检查草稿',
  finish: '结束任务',
}
function Timeline({ status, open }: { status?: RunStatus; open: boolean }) {
  if (!status) return null
  const events = status.events.filter(
    (e) => e.tool || e.diagnostic || e.check || e.checked || e.issue || (!replay && e.shape),
  )
  const corrected = events.find((e) => e.correction)
  const writes = events.filter((e) => e.tool === 'write_candidate' && e.effect === 'result')
  const started = events
    .slice(events.findLastIndex((e) => e.tool === 'write_candidate') + 1)
    .some((e) => e.ok === true && Array.isArray(e.checked) && e.checked.includes('startup'))
  return (
    <>
      <div className="milestones">
        {writes.length > 0 && (
          <div>
            <Icon name="check" />
            <div>
              已写入草稿<small>{writes.length > 1 ? '已收到新的写入请求' : '已收到完整脚本'}</small>
            </div>
          </div>
        )}
        {started && (
          <div>
            <Icon name="check" />
            <div>
              启动检查通过<small>已在独立环境中启动</small>
            </div>
          </div>
        )}
        {open && (
          <div>
            <Icon name="check" />
            <div>
              已开放预览<small>试试主要操作，核对结果是否符合预期</small>
            </div>
          </div>
        )}
      </div>
      {corrected?.issue && (
        <small className="correction" role="status">
          第 {corrected.turn} 轮{issueText(corrected.issue)}。
          {status.turns > corrected.turn ? '已请求模型纠正一次。' : '正在准备纠正。'}
        </small>
      )}
      <details className="steps">
        <summary>执行详情 · {status.turns} 轮</summary>
        {events.map((e) => (
          <div key={e.seq}>
            <span>第 {e.turn} 轮</span>
            {e.shape ? (
              <small>
                {e.shape.status === 'completed'
                  ? '已返回'
                  : e.shape.status === 'incomplete'
                    ? '未完成'
                    : '响应异常'}
                {' · '}
                {e.shape.calls} 个调用 · {e.shape.messages} 条消息
                {e.shape.reasoning > 0 && <> · {e.shape.reasoning} 条推理记录</>}
                {e.usage && (
                  <>
                    <br />
                    输入 {e.usage.input} · 输出 {e.usage.output} Token
                  </>
                )}
              </small>
            ) : e.issue ? (
              issueText(e.issue) + (e.correction ? '，请求纠正' : '')
            ) : e.tool ? (
              tools[e.tool]
            ) : e.check ? (
              '空数据试跑'
            ) : e.diagnostic ? (
              String(e.diagnostic)
            ) : e.ok ? (
              '检查通过'
            ) : (
              '检查未通过'
            )}
            {e.repeated ? '（复用结果）' : ''}
          </div>
        ))}
        {status.detail && (
          <small>
            {status.detail} · {status.runId.slice(0, 8)}
          </small>
        )}
      </details>
    </>
  )
}

function Feedback({ studio, busy }: { studio: Studio; busy: boolean }) {
  const [pin, setPin] = useState<FeedbackTarget>()
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [category, setCategory] = useState('启动')
  const [note, setNote] = useState('')
  const p = studio.project!
  const target = pin ?? feedbackTarget(p)
  const older = target.runId !== p.status.runId
  const text = older
    ? p.feedbackHistory?.findLast((entry) => entry.runId === target.runId)?.text
    : p.feedback
  const readOnly = busy || saving
  function edit() {
    setPin(target)
    const issue = text && text !== '做到了' ? text : ''
    setCategory(issue.split(' ')[0] || '启动')
    setNote(issue.slice(issue.indexOf(' ') + 1))
    setEditing(true)
  }
  async function save(value: string) {
    setSaving(true)
    if (await studio.feedback(target, value)) setEditing(false)
    setSaving(false)
  }
  return (
    <div className="feedback">
      <strong>
        V{target.version} · {text && !editing ? '你的反馈' : '这次做到了吗？'}
      </strong>
      {text && !editing ? (
        <>
          <p className="hint" role="status">
            反馈已保存在本机
          </p>
          <button disabled={readOnly} onClick={edit}>
            修改反馈
          </button>
        </>
      ) : (
        <>
          <div>
            <button disabled={readOnly} onClick={() => void save('做到了')}>
              <Icon name="check" />
              做到了
            </button>
            <button
              disabled={readOnly}
              aria-expanded={editing}
              onClick={() => (editing ? setEditing(false) : edit())}
            >
              <Icon name="alert" />
              有问题
            </button>
          </div>
          {editing && (
            <>
              <select
                disabled={readOnly}
                aria-label="问题类型"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                {['启动', '交互', '结果', '其他'].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
              <textarea
                disabled={readOnly}
                aria-label="问题描述"
                placeholder="补充说明（可选）"
                maxLength={300}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <button disabled={readOnly} onClick={() => void save(category + ' ' + note)}>
                仅记录到本机
              </button>
            </>
          )}
        </>
      )}
      {older && (
        <div>
          <button
            disabled={readOnly}
            onClick={() => {
              setPin(undefined)
              setEditing(false)
            }}
          >
            {editing ? '放弃草稿，' : ''}评价当前版本 V{p.version}
          </button>
        </div>
      )}
    </div>
  )
}

function Workspace({
  route,
  go,
  home,
}: {
  route: Route
  go: (r: Route) => void
  home: (keep: string, restore?: boolean) => Promise<void>
}) {
  const { task, project } = route
  const mount = useRef<HTMLDivElement>(null)
  const controller = useRef<Studio | null>(null)
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const [tab, setTab] = useState<'chat' | 'preview' | 'code'>('chat')
  const [large, setLarge] = useState(false)
  const [copied, setCopied] = useState('')
  const [draft, setDraft] = useState('')
  const [draftSaved, setDraftSaved] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const editor = useRef<HTMLTextAreaElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const touched = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const s = controller.current
  const busy = (s?.busy ?? true) || !!s?.change
  const p = s?.project
  const options = p && replay ? optionsFor(p.item.code) : []
  const editable = interactive || options.length > 0
  const review = s?.change?.review
  const chat = useRef<HTMLDivElement>(null)
  const status = s?.status
  const answer = status?.answer
  const canAnswer = answer?.outcome === 'clarify' && answer.source === 'Agent'
  const left = Math.min(6, status?.taskRemaining ?? 6)
  const open = !!s?.open
  const code = review?.item.code ?? s?.candidate?.code
  useEffect(() => {
    if (review) {
      setTab('preview')
      setLarge(false)
    }
  }, [review])
  const key = 'atom:draft:' + task.requestId
  useEffect(() => {
    const studio = new Studio(task, mount.current!, refresh)
    controller.current = studio
    if (project) studio.reopen(project)
    else void studio.start(!!route.resume)
    try {
      setDraft(sessionStorage.getItem(key) ?? '')
    } catch {
      studio.notice = '本页草稿存储不可用。'
    }
    refresh()
    const tick = setInterval(() => {
      if (studio.busy) setElapsed(Math.floor((Date.now() - task.started) / 1000))
      else clearInterval(tick)
    }, 1000)
    return () => {
      clearInterval(tick)
      studio.dispose()
    }
  }, [])
  useEffect(() => {
    if (open && !touched.current) setTab('preview')
    if (!open) setLarge(false)
  }, [open])
  useEffect(() => {
    if (s?.replacement) dialog.current?.showModal()
    else dialog.current?.close()
  }, [s?.replacement])
  function shrink() {
    setLarge(false)
    requestAnimationFrame(() => expand.current?.focus())
  }
  useEffect(() => {
    const listen = (e: globalThis.KeyboardEvent) => {
      if (large && e.key === 'Escape') shrink()
    }
    window.addEventListener('keydown', listen)
    return () => window.removeEventListener('keydown', listen)
  }, [large])
  const back = async (restore = false) => {
    if (busy) await s?.stop()
    await home(s?.project ? '' : task.goal, restore)
  }
  const submit = (demo = false) => {
    if (
      busy ||
      !status ||
      !answer ||
      left < 3 ||
      (!demo && (!draft.trim() || !canAnswer)) ||
      (demo && !answer.canDemo)
    )
      return
    const prev = task.continuation
    const clarification =
      prev?.kind === 'answer'
        ? {
            question: task.dialogue?.at(-1)?.message ?? '',
            answer: prev.answer!,
          }
        : (prev?.clarification ?? null)
    const continuation = {
      runId: status.runId,
      kind: demo ? ('demo' as const) : ('answer' as const),
      answer: demo ? null : draft.trim(),
      clarification,
      demo: prev?.kind === 'demo' ? (task.dialogue?.at(-1)?.message ?? null) : (prev?.demo ?? null),
    }
    const next = fresh({
      ...task,
      continuation,
      retryOf: undefined,
      title: demo ? '本地登记演示' : (exampleFor(draft)?.title ?? task.title),
    })
    next.dialogue = [
      ...(task.dialogue ?? []),
      { message: answer.message, reply: demo ? '已选择本地演示' : draft.trim() },
    ]
    go({ task: next })
  }
  const which = tab === 'code' ? 'code' : 'preview'
  const selected = tab === 'chat' ? 'chat' : which
  const retry = () => {
    if (!confirm(replay ? '重新运行本次样本？' : '重新生成将发起新的云端请求，是否继续？')) return
    go({
      task: fresh({ ...task, continuation: undefined, dialogue: undefined, retryOf: task.runId }),
    })
  }
  const focusChat = () => {
    touched.current = true
    setTab('chat')
    requestAnimationFrame(() => editor.current?.focus())
  }
  const saveDraft = () => {
    if (canAnswer) return submit()
    if (!draft.trim() || !s?.saved) return
    try {
      sessionStorage.setItem(key, draft)
      setDraftSaved(true)
    } catch {
      s.notice = '草稿未保存，请检查浏览器存储权限。'
      refresh()
      setDraftSaved(false)
    }
  }
  const sendChange = async () => {
    if (canAnswer) return submit()
    if (!s?.saved || !s.open || !draft.trim() || busy || s.change || !editable) return
    const text = draft
    setDraft('')
    setDraftSaved(false)
    try {
      sessionStorage.setItem(key, text)
    } catch {
      s.notice = '无法保存草稿'
    }
    const changed = await s.revise(text.trim())
    if (changed) {
      try {
        if (sessionStorage.getItem(key) === text) sessionStorage.removeItem(key)
      } catch {
        s.notice = '无法清理草稿'
      }
      setTab('preview')
    } else if (!s.question) setDraft((now) => now || text)
    else {
      setTab('chat')
      requestAnimationFrame(() => editor.current?.focus())
    }
  }
  const undo = async () => {
    if (
      !s ||
      !p?.previous ||
      busy ||
      (!interactive &&
        !confirm(
          '恢复 V' +
            p.previous.version +
            ' 的功能和需求，保留最新记录。未提交的输入会丢失，撤销后不能再退一步。',
        ))
    )
      return
    if (await s.revise('撤销上次修改', true)) setTab('preview')
  }
  useEffect(() => {
    if (chat.current && (s?.change || s?.changeError || p?.changes.length))
      chat.current.scrollTop = chat.current.scrollHeight
  }, [s?.change, s?.question, s?.changeError, p?.revision])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code!)
      setCopied('已复制')
    } catch {
      setCopied('请手动复制')
    }
    setTimeout(() => setCopied(''), 1800)
  }
  const state = s?.state
  const sampleHint = replay && task.title === 'AA 分账器' ? '上方填总金额，下方填人数' : undefined
  const duration = s?.change
    ? Math.floor((s.change.status?.events.at(-1)?.elapsedMs ?? 0) / 1000)
    : busy
      ? elapsed
      : Math.floor((status?.events.at(-1)?.elapsedMs ?? 0) / 1000)
  const label = review
    ? '试用 V' + review.version
    : s?.saving
      ? '正在保存'
      : busy
        ? '执行中'
        : s?.saved
          ? '已保存到本机'
          : s?.project
            ? '尚未保存'
            : answer
              ? '等待回复'
              : '未完成'
  const progress =
    s?.connection ||
    (status?.phase === 'probing'
      ? '正在隔离试跑'
      : status?.phase === 'deciding'
        ? replay
          ? '正在回放样本'
          : '等待模型决策'
        : route.resume
          ? '正在找回原任务'
          : '正在核对任务')
  const view = (target: 'preview' | 'chat' | 'code') => {
    touched.current = true
    setTab(target)
  }
  return (
    <div className={'workspace' + (large ? ' expanded' : '')} data-tab={selected}>
      <div className="topbar">
        <button
          className="return"
          aria-label="返回首页"
          title="返回首页"
          onClick={() => void back()}
        >
          <Mark />
          <span>Atom</span>
        </button>
        <div className="projectTitle">
          {task.title}
          {p ? ' · V' + p.version : ''}
        </div>
        {interactive && !hosted && <ModelDebug />}
        <span className={s?.saved && !busy ? 'saved' : ''} aria-live="polite">
          {label}
        </span>
        {interactive && !busy && s?.saved && (
          <button className="startApp" onClick={() => void back()}>
            新建应用
          </button>
        )}
        {busy && !review && (
          <button className="stop" onClick={() => void s?.stop()}>
            停止
          </button>
        )}
      </div>
      <div className="studioBody">
        <div className="conversation">
          <div className="scrollChat" ref={chat}>
            <b className="caption">你的需求</b>
            <div className="goal">{task.goal}</div>
            {task.dialogue?.map((entry, i) => (
              <div key={i}>
                <p>{entry.message}</p>
                <div className="addition">{entry.reply}</div>
              </div>
            ))}
            <div className="agentHead">
              <Mark />
              Atom{' '}
              <small>
                {replay ? '归档回放' : 'Agent'} · {duration ? duration + ' 秒' : '不足 1 秒'}
              </small>
            </div>
            {busy && !s?.change && (
              <p role="status">
                {progress}
                {status ? ' · 第 ' + status.turns + '/' + status.maxTurns + ' 轮' : ''}
                {elapsed >= 15 ? '，仍可停止' : ''}
              </p>
            )}
            {p?.changes.map((c) => (
              <div key={c.revision} className="historyItem">
                <span>{c.goal}</span>
                <b>
                  {c.undo ? '已恢复' : '已采用'} V{c.version}
                </b>
              </div>
            ))}
            {s?.change && (
              <div role="status" className="changeStatus">
                {s.change.goal}
                <small>{s.change.message}</small>
              </div>
            )}
            {s?.question && (
              <div className="answer">
                <b>Agent 提问</b>
                <p>{s.question.message}</p>
                <small>补充后最多 {s.question.left} 轮</small>
                <button
                  onClick={() => {
                    s.question = undefined
                    refresh()
                  }}
                >
                  取消补充
                </button>
              </div>
            )}
            {s?.changeError && <div role="alert">{s.changeError}</div>}
            <Timeline
              status={s?.change?.status ?? s?.failedChange ?? status}
              open={open && !s?.change && !s?.failedChange}
            />
            {s?.error && (
              <div role="alert">
                {s.error}
                {!replay && !s.saved && !!status?.turns && ' 已发出的请求可能计费。'}
              </div>
            )}
            {s?.error && !s.project && !busy && (
              <div className="row">
                <button onClick={() => void back()}>修改描述</button>
                {task.runId && status?.reason !== 'delivery_requested' && (
                  <button onClick={retry}>{replay ? '重试样本' : '重新生成'}</button>
                )}
              </div>
            )}
            {answer && (
              <div className="answer">
                <b>
                  {answer.source === 'platform'
                    ? '平台提示'
                    : canAnswer
                      ? 'Agent 提问'
                      : 'Agent 说明'}
                </b>
                <p>{answer.message}</p>
                {(canAnswer || answer.canDemo) && (
                  <small>
                    {left < 3
                      ? '剩余轮数不足以交付新稿，请返回首页。'
                      : '继续执行最多 ' + left + ' 轮'}
                  </small>
                )}
                {answer.canDemo && (
                  <button className="primary" disabled={left < 3} onClick={() => submit(true)}>
                    改做本地演示
                  </button>
                )}
                {!canAnswer && <button onClick={() => void back()}>修改描述</button>}
              </div>
            )}
            {s?.notice && <p role="alert">{s.notice}</p>}
            {s?.project && !s.saved && !busy && (
              <div className="row">
                <button disabled={s.saving} onClick={() => void s.save()}>
                  重试保存
                </button>
                <button onClick={() => void back(true)}>返回原作</button>
              </div>
            )}
            {s?.saved && <Feedback key={p?.item.id} studio={s} busy={busy} />}
          </div>
          {s?.saved && p && (
            <div className="versions">
              <div>
                <small>
                  V{p.version} · 修订 {p.revision}
                </small>
                {p.previous && (
                  <button disabled={busy || !open} onClick={() => void undo()}>
                    撤销上次修改
                  </button>
                )}
              </div>
              {options.length > 0 && (
                <div className="suggestions">
                  {options.map((option) => (
                    <button
                      key={option}
                      onClick={() => {
                        if (draft.trim() && draft !== option && !confirm('替换输入中的草稿？'))
                          return
                        setDraft(option)
                        setDraftSaved(false)
                        editor.current?.focus()
                      }}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="composer">
            <textarea
              ref={editor}
              maxLength={4096}
              aria-label="继续对话"
              placeholder={
                canAnswer || s?.question
                  ? '补充你的需求…'
                  : p
                    ? interactive
                      ? '继续描述想改的功能，例如增加服务费开关…'
                      : !replay
                        ? '云端修改尚未开放，可在本页保存草稿…'
                        : options.length
                          ? '选择上方示例，或输入相同的修改要求…'
                          : '当前样本已无其他修改示例，可保存草稿…'
                    : '描述想修改的地方…'
              }
              value={draft}
              onChange={(e) => {
                touched.current = true
                setDraft(e.target.value)
                setDraftSaved(false)
              }}
              onKeyDown={(e) => shortcut(e, sendChange)}
            />
            <div>
              <small>
                {canAnswer
                  ? '本次补充 · 最多 ' + left + ' 轮'
                  : draftSaved
                    ? '草稿已留在此标签页'
                    : busy
                      ? '可以先起草，不会自动发送'
                      : s?.project
                        ? '基于 V' +
                          p?.version +
                          (interactive
                            ? ' · 发送需求和源码至云端'
                            : replay
                              ? ' · 离线示例'
                              : ' · 云端修改尚未开放')
                        : '仅起草，不会自动发送'}
              </small>
              {s?.saved && (
                <button className="draft" disabled={!draft.trim()} onClick={saveDraft}>
                  存草稿
                </button>
              )}
              <button
                className="primary"
                disabled={
                  !draft.trim() || busy || (canAnswer ? left < 3 : !s?.saved || !open || !editable)
                }
                onClick={() => void sendChange()}
              >
                {canAnswer || s?.question ? '发送补充' : '发送修改'}
                <Icon name="arrow" />
              </button>
            </div>
          </div>
        </div>
        <div className="workTools">
          <button className="chatTab" aria-pressed={tab === 'chat'} onClick={() => view('chat')}>
            <Icon name="list" />
            对话
          </button>
          <button
            aria-pressed={which === 'preview' && tab !== 'chat'}
            onClick={() => view('preview')}
          >
            <Icon name="screen" />
            预览
          </button>
          <button aria-pressed={tab === 'code'} disabled={!code} onClick={() => view('code')}>
            <Icon name="code" />
            代码
          </button>
          <div className="rightTools">
            {which === 'code' ? (
              <button
                aria-label="复制代码"
                title="复制完整的原始 app.js"
                onClick={() => void copy()}
              >
                <Icon name="doc" />
                {copied || <span>复制源码</span>}
              </button>
            ) : (
              <>
                <button
                  disabled={!s?.saved || busy || state?.phase === 'loading'}
                  aria-label="重新运行"
                  onClick={() => {
                    if (s?.project && confirm('重新运行会丢失尚未提交的输入，是否继续？'))
                      s.reopen(s.project)
                  }}
                >
                  <Icon name="refresh" />
                  <span>重新运行</span>
                </button>
                {s?.saved && open && !busy && (
                  <button aria-label="停止预览" title="停止预览" onClick={() => s.stopPreview()}>
                    <Icon name="stop" />
                  </button>
                )}
              </>
            )}
            <button
              disabled={which !== 'code' && (!open || busy)}
              ref={expand}
              aria-label={large ? '退出放大' : which === 'code' ? '放大代码' : '放大预览'}
              title={large ? '退出放大' : which === 'code' ? '放大代码' : '放大预览'}
              onClick={() => {
                if (large) shrink()
                else {
                  view(which)
                  setLarge(true)
                }
              }}
            >
              <svg className="icon" viewBox="0 0 24 24">
                <path
                  d={
                    large
                      ? 'M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5'
                      : 'M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5'
                  }
                />
              </svg>
            </button>
          </div>
        </div>
        <div className="visual">
          {review && (
            <div className="reviewBar">
              <div>
                <strong>
                  {s?.change?.undo ? '撤销预览' : '试用稿'} · V{review.version}
                </strong>
                <small>
                  请核对功能与原有记录。试用操作不保存，
                  {s?.change?.undo ? '恢复后无法再撤销。' : '放弃后仍保留 V' + p?.version + '。'}
                </small>
              </div>
              <div className="reviewActions">
                <button onClick={() => s?.change?.decide(false)}>
                  {s?.change?.undo ? '取消撤销' : '放弃修改'}
                </button>
                <button className="primary" onClick={() => s?.change?.decide(true)}>
                  {s?.change?.undo ? '恢复' : '采用'} V{review.version}
                </button>
              </div>
            </div>
          )}
          <div className="panelFrame">
            <div className="mount" ref={mount} hidden={!open || tab === 'code'} inert={!open} />
            {tab === 'code' && code ? (
              <CodeReader key={(review?.item ?? s?.candidate)?.hash} code={code} />
            ) : (
              !open && (
                <div className="placeholder">
                  <img alt="" src={plane} />
                  <b>
                    {(s?.change?.paused && s.change.message) ||
                      s?.error ||
                      answer?.message ||
                      (state && ['stopped', 'loading'].includes(state.phase) && state.message) ||
                      '启动检查通过后即可试用'}
                  </b>
                  <p>{mode} · 请勿输入敏感信息</p>
                </div>
              )
            )}
          </div>
          <div className="footline">
            <span>
              {s?.project?.demo && <b>本地演示</b>}{' '}
              {s?.change?.paused
                ? '正在核对本机副本'
                : tab === 'code'
                  ? '只读源码 · ' + (review?.item ?? s?.candidate)?.hash.slice(0, 10)
                  : open
                    ? (sampleHint ?? state?.message)
                    : '仅本机预览'}
            </span>
            {state?.confirmed !== undefined && open && tab !== 'code' && (
              <small>本次预览已确认 {state.confirmed} 次写入</small>
            )}
            <span>
              {replay ? '离线样本' : interactive ? '云端生成 · 提交可能计费' : '仅本机查看'} ·
              请勿输入敏感信息
            </span>
          </div>
          <button className="mobileChat" onClick={focusChat}>
            继续修改
          </button>
        </div>
      </div>
      <dialog
        ref={dialog}
        onCancel={(e) => {
          e.preventDefault()
          if (!s?.saving) void back(true)
        }}
      >
        <h2>替换本机保存的作品？</h2>
        <p>
          只保留一份作品。保存「{task.title}」将移除「{task.expected?.title}
          」的代码和反馈，并尝试清理原作的本机记录。此操作无法撤销。
        </p>
        <div className="row">
          <button autoFocus disabled={s?.saving} onClick={() => void back(true)}>
            保留原作
          </button>
          <button className="primary" disabled={s?.saving} onClick={() => void s?.save()}>
            替换并保存
          </button>
        </div>
      </dialog>
    </div>
  )
}
