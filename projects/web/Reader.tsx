import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { parser as js } from '@lezer/javascript'
import { parser as css } from '@lezer/css'
import { highlightTree, classHighlighter } from '@lezer/highlight'
import { Icon } from '../../web/Icon.tsx'
import { Preview, type VersionControls } from './Preview.tsx'
import { compare } from './diff.ts'
import { source, problem, type Snapshot } from './data.ts'

const paths = {
  folder: 'M2 6V4h8l2 3h10v13H2z',
  copy: 'M8 8h13v13H8zM16 5V3H3v13h2',
  wrap: 'M3 6h18M3 11h14a4 4 0 1 1 0 8h-4m3-3-3 3 3 3M3 16h5',
}
function Glyph({ icon }: { icon: keyof typeof paths }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[icon]} />
    </svg>
  )
}
const marks = { added: 'A', modified: 'M', deleted: 'D' }
const jsTS = js.configure({ dialect: 'ts jsx' })
const lockPath = 'atom-lock.json'

/** Expose the verified lock as a read-only listing, never as an editable project source. */
function lockText(snapshot?: Snapshot) {
  const lock = snapshot?.evidence?.npmLock
  return lock ? JSON.stringify({ format: lock.format, packages: lock.entries }, null, 2) : undefined
}

/** Tokenize as inert text. A listing failure cannot load or evaluate user code. */
function tokens(path: string, text: string) {
  const rows: ReactNode[][] = [[]]
  let index = 0
  function append(piece: string, style?: string) {
    for (const [n, chunk] of piece.split(/\r\n?|\n/).entries()) {
      if (n) rows.push([])
      if (chunk)
        rows.at(-1)!.push(
          style ? (
            <span key={index++} className={style}>
              {chunk}
            </span>
          ) : (
            chunk
          ),
        )
    }
  }
  try {
    const parser = path.endsWith('.css') ? css : jsTS
    let last = 0
    highlightTree(parser.parse(text), classHighlighter, (a, b, style) => {
      append(text.slice(last, a))
      append(text.slice(a, b), style)
      last = b
    })
    append(text.slice(last))
    return rows
  } catch {
    return text.split(/\r\n?|\n/).map((s) => [s])
  }
}

function Tree({
  paths: files,
  folder = '',
  selected,
  choose,
  snapshot,
}: {
  paths: string[]
  folder?: string
  selected: string
  choose: (path: string) => void
  snapshot: Snapshot
}) {
  const items = new Set(
    files.filter((p) => p.startsWith(folder)).map((p) => p.slice(folder.length).split('/')[0]!),
  )
  return (
    <div className="branch">
      {[...items].map((name) => {
        const path = folder + name
        if (!files.includes(path))
          return (
            <details open key={path}>
              <summary>
                <Icon name="right" />
                <Glyph icon="folder" />
                {name}
              </summary>
              <Tree
                paths={files}
                folder={path + '/'}
                selected={selected}
                choose={choose}
                snapshot={snapshot}
              />
            </details>
          )
        const change = snapshot.changes.find((c) => c.path === path)
        const ext = name.split('.').at(-1)!
        return (
          <button
            key={path}
            title={path}
            aria-pressed={selected === path}
            onClick={() => choose(path)}
          >
            <b className={'ext ' + ext}>
              {ext === 'css' ? '#' : ext === 'tsx' ? '◇' : ext.toUpperCase()}
            </b>
            <span>{name}</span>
            {change && <small className={change.kind}>{marks[change.kind]}</small>}
          </button>
        )
      })}
    </div>
  )
}

function Listing({
  path,
  diff,
  before,
  after,
}: {
  path: string
  diff: boolean
  before?: string
  after?: string
}) {
  const [page, turn] = useState(0)
  const lines = useMemo(
    () => (diff ? compare(before, after) : tokens(path, after ?? '')),
    [diff, path, before, after],
  )
  const scroll = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!diff) return
    const first = lines.findIndex((line) => !Array.isArray(line) && line.mark !== ' ')
    turn(Math.max(0, Math.floor(first / 800)))
  }, [diff, lines])
  useEffect(() => {
    if (!diff) return
    const target = scroll.current?.querySelector('.plus,.minus') as HTMLElement | null
    if (target && scroll.current)
      scroll.current.scrollTop = Math.max(0, target.offsetTop - scroll.current.clientHeight / 3)
  }, [diff, page, lines])
  const count = Math.max(1, Math.ceil(lines.length / 800))
  return (
    <>
      <div
        ref={scroll}
        className={'listing' + (diff ? ' difference' : '')}
        key={page}
        tabIndex={0}
        aria-label={diff ? '逐行差异' : '文件内容'}
      >
        <pre>
          {lines.slice(page * 800, page * 800 + 800).map((line, index) =>
            Array.isArray(line) ? (
              <span className="line" key={index}>
                <i>{page * 800 + index + 1}</i>
                <code>{line}</code>
              </span>
            ) : (
              <span
                className={
                  'line ' + (line.mark === '+' ? 'plus' : line.mark === '-' ? 'minus' : '')
                }
                key={index}
              >
                <i>{line.old}</i>
                <i>{line.next}</i>
                <i>{line.mark}</i>
                <code>{line.text.replace(/\r?\n$|\r$/, '')}</code>
              </span>
            ),
          )}
        </pre>
      </div>
      {count > 1 && (
        <div className="pager">
          <button disabled={!page} onClick={() => turn(page - 1)}>
            上一页
          </button>
          {page + 1} / {count}
          <button disabled={page === count - 1} onClick={() => turn(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </>
  )
}

/** Fetch only the selected immutable snapshot and its actual parent, independent of the edit head. */
export function Reader({
  project,
  id,
  latest,
  back,
  trial,
}: {
  trial?: {
    controls?: VersionControls
    csrf: string
    active: boolean
    change: (on: boolean) => void
  }
  project: string
  id: string
  latest: boolean
  back: () => void
}) {
  const [snapshot, set] = useState<Snapshot>()
  const [parent, prior] = useState<Snapshot>()
  const [path, choose] = useState('')
  const [diff, view] = useState(false)
  const [wrap, toggle] = useState(() => window.matchMedia('(max-width: 760px)').matches)
  const [notice, notify] = useState('')
  const [error, fail] = useState('')
  const [reload, retry] = useState(0)
  useEffect(() => {
    let live = true
    fail('')
    void source(project, id)
      .then(async (s) => {
        if (!live) return
        set(s)
        choose(s.changes.find((c) => c.kind !== 'deleted')?.path ?? s.candidate.files[0]!.path)
        if (s.parent) {
          const p = await source(project, s.parent)
          if (live) prior(p)
        }
      })
      .catch((e) => {
        if (live) fail(problem(e))
      })
    return () => {
      live = false
    }
  }, [project, id, reload])
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => notify(''), 2200)
      return () => clearTimeout(timer)
    }
  }, [notice])
  if (error)
    return (
      <div className="empty" role="alert">
        {error}
        <button onClick={() => retry(reload + 1)}>重新加载</button>
      </div>
    )
  if (!snapshot) return <div className="empty">读取工程文件…</div>
  const files = snapshot.candidate.files
  const paths = [
    ...files.map((f) => f.path),
    ...(snapshot.evidence?.npmLock ? [lockPath] : []),
    ...snapshot.changes.filter((c) => c.kind === 'deleted').map((c) => c.path),
  ].sort()
  const after = path === lockPath ? lockText(snapshot) : files.find((f) => f.path === path)?.source
  const before =
    path === lockPath
      ? lockText(parent)
      : parent?.candidate.files.find((f) => f.path === path)?.source
  const ready = !snapshot.parent || !!parent
  const mode = diff || after === undefined
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(after ?? before ?? '')
      notify('已复制原文')
    } catch {
      notify('请选中代码复制')
    }
  }
  return (
    <div className={'reader' + (wrap ? ' wrap' : '')}>
      <div className="toolbar">
        <strong>
          {trial?.controls?.version ? 'V' + trial.controls.version : '草稿 ' + snapshot.revision}
        </strong>
        {!latest && (
          <button className="link" onClick={back}>
            回到最新
          </button>
        )}
        <div className="tabs">
          {trial && (
            <button aria-pressed={trial.active} onClick={() => trial.change(true)}>
              预览
            </button>
          )}
          <button
            aria-pressed={!trial?.active && !mode}
            disabled={after === undefined}
            onClick={() => {
              trial?.change(false)
              view(false)
            }}
          >
            源码
          </button>
          <button
            aria-pressed={!trial?.active && mode}
            onClick={() => {
              trial?.change(false)
              view(true)
            }}
          >
            变更 {snapshot.changes.length}
          </button>
        </div>
      </div>
      {trial?.active ? (
        <Preview project={project} id={id} csrf={trial.csrf} controls={trial.controls} />
      ) : (
        <>
          <div className="explorer">
            <nav aria-label="工程文件">
              <h3>
                文件 <span>{files.length + Number(!!snapshot.evidence?.npmLock)}</span>
              </h3>
              <Tree paths={paths} selected={path} choose={choose} snapshot={snapshot} />
            </nav>
            <section className="editor">
              <div className="filebar">
                <span title={path}>{path}</span>
                <select aria-label="切换文件" value={path} onChange={(e) => choose(e.target.value)}>
                  {paths.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
                <small role="status">{notice}</small>
                <button
                  aria-label="自动换行"
                  title="自动换行"
                  aria-pressed={wrap}
                  onClick={() => toggle(!wrap)}
                >
                  <Glyph icon="wrap" />
                </button>
                <button
                  aria-label="复制原文"
                  title="复制原文"
                  disabled={!after && !before}
                  onClick={() => void copy()}
                >
                  <Glyph icon="copy" />
                </button>
              </div>
              {mode && (
                <div className="baseline">
                  {snapshot.parent ? '草稿 ' + (snapshot.revision - 1) : '空工程'} → 草稿{' '}
                  {snapshot.revision}　
                  {ready &&
                    (before === after
                      ? '无变化'
                      : before === undefined
                        ? '新增文件'
                        : after === undefined
                          ? '删除文件'
                          : '修改文件')}
                </div>
              )}
              {mode && !ready ? (
                <p>读取基准…</p>
              ) : (
                <Listing key={path + mode} path={path} before={before} after={after} diff={mode} />
              )}
            </section>
          </div>
          <footer>
            <Icon name="safety" />
            {path === lockPath
              ? '构建时锁定的依赖 · 平台生成'
              : trial
                ? '静态检查通过 · 工程快照'
                : '静态检查通过 · 尚未构建或运行'}
            <span>UTF-8　只读</span>
          </footer>
        </>
      )}
    </div>
  )
}
