import { useEffect, useState, useRef, useSyncExternalStore } from 'react'
import type { DebugTurn } from '../server/agent/debug.ts'
import { clearTrace, debugSnapshot, setDebug, subscribeDebug } from './debug.ts'
import './debug.css'

/** Unwrap JSON-encoded messages for reading without interpreting generated code or HTML. */
function readable(value: unknown, depth = 0): string {
  if (depth > 6 || value == null || typeof value !== 'object') return String(value)
  return Object.entries(value)
    .map(([key, part]) => {
      let body = part
      if (
        typeof part === 'string' &&
        ['content', 'output', 'arguments'].includes(key) &&
        part.startsWith('{')
      ) {
        try {
          body = JSON.parse(part)
        } catch {
          body = part
        }
      }
      if (body !== null && typeof body === 'object')
        return key + '\n' + readable(body, depth + 1).replace(/^/gm, '  ')
      return key + '  ' + String(body)
    })
    .join('\n')
}

/** Read the temporary trace only while visible. Dashboard data never becomes project state. */
export function ModelDebug() {
  const { enabled, runId, revision, ended, detail } = useSyncExternalStore(
    subscribeDebug,
    debugSnapshot,
  )
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [turns, setTurns] = useState<DebugTurn[]>([])
  const [index, setIndex] = useState<number>()
  const [side, setSide] = useState<'input' | 'output'>('input')
  const [json, setJson] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  useEffect(() => {
    setTurns([])
    setIndex(undefined)
    setError('')
  }, [open, runId])
  useEffect(() => {
    if (!open || !runId || !enabled) return
    const controller = new AbortController()
    let expiry: number | undefined
    const started = Date.now()
    const current = () => !controller.signal.aborted && debugSnapshot().runId === runId
    fetch('/api/runs/' + encodeURIComponent(runId) + '/debug', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
      cache: 'no-store',
      redirect: 'error',
    })
      .then(async (res) => {
        if (!res.ok) throw Error('trace')
        const next: DebugTurn[] = await res.json()
        if (current()) {
          setTurns(next)
          setError('')
          const ttl = Number(res.headers.get('x-atom-debug-ttl'))
          expiry = window.setTimeout(
            () => {
              if (current()) {
                setTurns([])
                setError('调试记录已过期。')
              }
            },
            Math.max(0, ttl - (Date.now() - started)),
          )
        }
      })
      .catch(() => {
        if (current()) {
          setTurns([])
          setError('调试记录已过期或连接中断，关闭后重新打开可再试。')
        }
      })
    return () => {
      controller.abort()
      window.clearTimeout(expiry)
    }
  }, [open, enabled, runId, revision])
  const turn = index === undefined ? turns.at(-1) : turns[index]
  const value = turn?.[side]
  const display = value ? (json ? JSON.stringify(value, null, 2) : readable(value)) : ''
  useEffect(() => setCopied(''), [display])
  async function toggle() {
    setDebug({ enabled: !enabled })
    if (enabled && runId) {
      try {
        await clearTrace(runId)
      } catch {
        setError('未确认服务端清除，任务结束后最多保留 10 分钟。')
      }
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(display)
      setCopied('已复制')
    } catch {
      setCopied('请手动复制')
    }
  }
  return (
    <>
      <button
        className="debugButton"
        aria-label="模型调试"
        aria-pressed={enabled}
        onClick={() => {
          setOpen(true)
          dialog.current?.showModal()
        }}
      >
        <span aria-hidden="true">&lt;/&gt;</span>调试{enabled ? '中' : ''}
      </button>
      <dialog
        className="debugPanel"
        ref={dialog}
        aria-label="模型调试"
        onClose={() => setOpen(false)}
      >
        <div className="debugHead">
          <h2>模型调试</h2>
          <label>
            <input type="checkbox" checked={enabled} onChange={() => void toggle()} />
            开启调试
          </label>
          <button aria-label="关闭调试面板" onClick={() => dialog.current?.close()}>
            关闭
          </button>
        </div>
        <p>
          从下次提交开始，临时查看本标签页最近一次任务的需求、源码和模型回复。已过滤标记的凭据和推理内容。复制前请检查敏感信息。
        </p>
        <p>关闭开关可清除记录。任务结束后最多保留 10 分钟，刷新页面会重置开关。</p>
        {error && <p role="alert">{error}</p>}
        {enabled && !runId && (
          <div className="debugEmpty">已开启。关闭面板后，提交需求或修改即可查看。</div>
        )}
        {open && enabled && runId && (
          <>
            <div className="debugTurns">
              {turns.map((entry, i) => (
                <button
                  key={entry.turn}
                  onClick={() => setIndex(i)}
                  aria-pressed={entry.turn === turn?.turn}
                >
                  第 {entry.turn} 轮
                </button>
              ))}
              <small>
                {runId.slice(0, 8)} · {detail ?? (ended ? '已结束' : '执行中')}
              </small>
            </div>
            <div className="debugTabs">
              <button aria-pressed={side === 'input'} onClick={() => setSide('input')}>
                模型输入
              </button>
              <button aria-pressed={side === 'output'} onClick={() => setSide('output')}>
                模型输出
              </button>
              <button aria-pressed={json} onClick={() => setJson(!json)}>
                JSON
              </button>
              <button disabled={!display} onClick={() => void copy()}>
                {copied || '复制'}
              </button>
            </div>
            {turn?.policy && (
              <p role="alert">
                平台拦截了 {turn.policy.rule}
                {turn.policy.line && (
                  <>
                    ，位置在草稿第 {turn.policy.line} 行、第 {turn.policy.column} 列
                  </>
                )}
                。请查看写入草稿轮次的模型输出。
              </p>
            )}
            <pre key={turn?.turn + '-' + side + '-' + json} tabIndex={0}>
              {display || (ended ? '没有可安全展示的内容。' : '等待模型返回…')}
            </pre>
          </>
        )}
      </dialog>
    </>
  )
}
