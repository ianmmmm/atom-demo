import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Sample } from '../shared/contracts.ts'
import { preview, type State } from './runtime.ts'
import './styles.css'
import { Desk } from './desk.tsx'
import { CodeReader } from './CodeReader.tsx'
import plane from './plane.svg'

import { Icon, type SymbolName } from './Icon.tsx'
const symbols: Record<string, SymbolName> = { split1: 'calc', todo1: 'list', todo3: 'doc' }
const initial: State = { phase: 'idle', message: '等待选择样本' }

/** Fetch the local archive through a short-lived anonymous desk session. Never initiate inference. */
async function load(signal: AbortSignal): Promise<Sample[]> {
  const session = await fetch('/api/session', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (!session.ok || (await session.json()).generation !== false) throw Error('Session unavailable')
  const result = await fetch('/api/examples', { signal })
  if (!result.ok) throw Error('Archive unavailable')
  return result.json()
}

/** The active preview owns its documents until stopped. Switching views only changes visibility. */
function Workbench() {
  const [items, setItems] = useState<Sample[]>([])
  const [problem, setProblem] = useState(false)
  const [current, setCurrent] = useState<Sample>()
  const [state, setState] = useState<State>(initial)
  const [fresh, setFresh] = useState(false)
  const [source, setSource] = useState(false)
  const area = useRef<HTMLDivElement>(null)
  const dispose = useRef<() => void>(() => {})
  const live = state.phase === 'ready' || state.phase === 'loading'
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
      .then(setItems)
      .catch(() => {
        if (!controller.signal.aborted) setProblem(true)
      })
    return () => {
      controller.abort()
      dispose.current()
    }
  }, [])
  function launch(item: Sample, clean = false) {
    if (!area.current) return
    dispose.current()
    setSource(false)
    setCurrent(item)
    setFresh(clean)
    dispose.current = preview(area.current, item, setState, clean)
  }
  function stop() {
    dispose.current()
    setState({ phase: 'stopped', message: '已停止预览' })
    setSource(false)
  }
  const failed = state.phase === 'failed'
  return (
    <>
      <header>
        <strong className="brand">
          <svg viewBox="0 0 36 36" aria-hidden="true">
            <path fill="#254fe3" d="M1 13.5 35 4 20.5 33 14 20 8 23l2.1-6Z" />
            <path fill="#759aff" d="M1 13.5 35 4 10 17Z" />
            <path fill="white" d="M10 17 35 4 14 20 8 23Z" />
            <path fill="#173799" d="M8 23 14 20 15 22Z" />
          </svg>
          Atom
        </strong>
        <span className="trail">应用预览</span>
        <span className="tag">
          <Icon name="device" />
          归档体验
        </span>
      </header>
      <main data-phase={state.phase}>
        <aside>
          <h1>试用归档应用</h1>
          <p>选择一份历史生成的代码，在独立环境中运行。</p>
          <section className="choices" aria-label="归档样本">
            {items.map((item) => (
              <button
                key={item.id}
                aria-pressed={item === current}
                disabled={item === current && live}
                onClick={() => launch(item)}
              >
                <Icon name={symbols[item.id] ?? 'doc'} />
                {item.title}
                <Icon name="right" />
              </button>
            ))}
            {!items.length && !problem && <p>正在读取归档…</p>}
            {problem && (
              <div role="alert">
                无法加载归档，请检查本机服务。<button onClick={() => location.reload()}>重新加载</button>
              </div>
            )}
          </section>
          {current && (
            <section className="info">
              <h2>关于样本</h2>
              <p>{current.description}</p>
              <small>
                来源　C-{current.id}　·　{new TextEncoder().encode(current.code).length} 字节
              </small>
              <small title={current.hash}>SHA-256　{current.hash.slice(0, 16)}…</small>
            </section>
          )}
          <div className="cloud">
            <span>
              <Icon name="cloud" />
              云端生成未开启
            </span>
            {current && (
              <button
                className="fresh"
                disabled={state.phase === 'loading'}
                onClick={() => launch(current, !fresh)}
              >
                {fresh ? '返回原样本' : '空数据试跑'}
              </button>
            )}
            <button disabled>生成应用</button>
          </div>
        </aside>
        <section className="work">
          <nav aria-label="工作台">
            <button aria-pressed={!source} onClick={() => setSource(false)}>
              <Icon name="screen" />
              预览
            </button>
            <button disabled={!current} aria-pressed={source} onClick={() => setSource(true)}>
              <Icon name="code" />
              代码
            </button>
            {current && (
              <div className="actions">
                {live && (
                  <button onClick={stop}>
                    <Icon name="stop" />
                    停止预览
                  </button>
                )}
                <button
                  title="只在本机重跑，未保存的输入将清空"
                  disabled={state.phase === 'loading'}
                  onClick={() => launch(current, fresh)}
                >
                  <Icon name="refresh" />
                  重新运行
                </button>
              </div>
            )}
          </nav>
          <div className="panel">
            <div className="mount" hidden={source || state.phase !== 'ready'} ref={area} />
            {source && current ? (
              <CodeReader key={current.hash} code={current.code} />
            ) : !current ? (
              <div className="welcome">
                <img src={plane} alt="" />
                <h2>先试试一个小应用</h2>
                <p>从 AA 分账器开始，看看 120 元分给 3 人是多少。</p>
                {items[0]?.id === 'split1' && (
                  <button className="primary" onClick={() => launch(items[0]!)}>
                    运行分账器 <Icon name="arrow" />
                  </button>
                )}
              </div>
            ) : (
              state.phase !== 'ready' && (
                <div className="welcome" role="status">
                  <Icon name={failed ? 'alert' : 'screen'} />
                  <h2>{state.message}</h2>
                  {failed && (
                    <button className="primary" onClick={() => setSource(true)}>
                      查看只读代码
                    </button>
                  )}
                </div>
              )
            )}
          </div>
          <footer aria-live="polite">
            <span>
              <Icon name={state.phase === 'ready' ? 'check' : 'safety'} />
              {source ? '只读源码' : state.phase === 'ready' ? state.message : '仅本机预览'}
            </span>
            <span>使用测试数据 · 请勿输入敏感信息</span>
          </footer>
        </section>
      </main>
    </>
  )
}

createRoot(document.getElementById('desk')!).render(
  document.documentElement.dataset.mode === 'archive' ? <Workbench /> : <Desk />,
)
