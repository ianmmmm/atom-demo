import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Listing, SourceFile } from './codeSyntax.ts'
import { Icon } from './Icon.tsx'
import './reader.css'

const icons = {
  files: 'M3 4h18v16H3zM9 4v16',
  find: 'M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  wrap: 'M3 6h18M3 11h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 16h4',
  next: 'M6 9l6 6 6-6',
  prev: 'M6 15l6-6 6 6',
  close: 'M6 6l12 12M6 18 18 6',
}
function Tool({
  name,
  label,
  press,
  active,
}: {
  name: keyof typeof icons
  label: string
  press: () => void
  active?: boolean
}) {
  return (
    <button aria-label={label} title={label} onClick={press} aria-pressed={active}>
      <svg className="icon" aria-hidden="true" viewBox="0 0 24 24">
        <path d={icons[name]} />
      </svg>
    </button>
  )
}
function Badge({ file }: { file: SourceFile }) {
  return (
    <i aria-hidden="true" className={'fileIcon ' + file.language}>
      {{ js: 'JS', html: '<>', css: '#' }[file.language]}
    </i>
  )
}
const empty: Listing = { text: '', parts: [], symbols: [] }

/** Split only for presentation. Keep original line separators, and render every token as React text. */
function rows(
  listing: Listing,
  query: string,
  expanded: number[],
  toggle: (line: number) => void,
  search: boolean,
) {
  const { text, parts } = listing
  const matches: number[] = []
  const result: ReactNode[] = []
  let start = 0,
    token = 0,
    skipUntil = 0
  const filter = query.toLowerCase()
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const chunk = line[0]
    if (!chunk && text.length && !/[\r\n]$/.test(text)) break
    const count = result.length + 1
    if (count < skipUntil) {
      result.push(null)
      start += chunk.length
      continue
    }
    const fold = !search && listing.folds?.find((f) => f.first === count)
    const expandedHere = expanded.includes(count)
    if (fold && !expandedHere) skipUntil = fold.last
    const end = start + (fold ? chunk.replace(/[\r\n]+$/, '').length : chunk.length)
    const pieces: ReactNode[] = []
    let pos = start
    const lower = filter ? chunk.toLowerCase() : ''
    let hit = filter ? lower.indexOf(filter) : -1
    if (hit >= 0) matches.push(count)
    while (pos < end) {
      while (token < parts.length && parts[token]!.stop <= pos) token++
      const part = parts[token]
      const inside = !!part && pos >= part.start
      const highlighted = hit >= 0 && pos >= start + hit
      const boundary = hit < 0 ? end : start + hit + (highlighted ? filter.length : 0)
      const stop = Math.min(end, part ? (inside ? part.stop : part.start) : end, boundary)
      const value = text.slice(pos, stop)
      pieces.push(
        highlighted ? (
          <mark key={pos}>{value}</mark>
        ) : inside ? (
          <span key={pos} className={part.style}>
            {value}
          </span>
        ) : (
          value
        ),
      )
      pos = stop
      if (highlighted && pos === boundary) hit = lower.indexOf(filter, pos - start)
    }
    result.push(
      <span className="sourceRow" key={count} data-line={count}>
        {pieces}
        {fold && (
          <>
            <button
              className="sourceFold"
              aria-expanded={expandedHere}
              aria-label={(expandedHere ? '折叠' : '展开') + fold.language + ' 片段'}
              data-label={
                (expandedHere ? '收起 ' : '展开 ') +
                fold.language +
                ' · ' +
                (fold.last - fold.first - 1) +
                ' 行'
              }
              onClick={() => toggle(count)}
            />
            {text.slice(end, start + chunk.length)}
          </>
        )}
      </span>,
    )
    start += chunk.length
  }
  return { result, matches }
}

/** Read the active version or trial snapshot without touching the preview, saved code or the model. */
export function CodeReader({ code }: { code: string }) {
  const [files, setFiles] = useState<SourceFile[]>([])
  const [active, setActive] = useState(0)
  const [raw, setRaw] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [sidebar, setSidebar] = useState<boolean>()
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(1)
  const [expanded, setExpanded] = useState<number[]>([])
  const [copied, setCopied] = useState('')
  const [listing, setListing] = useState<Listing>()
  const [unavailable, setUnavailable] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  const source = useRef<HTMLPreElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const file = files[active]
  const [compact, setCompact] = useState(false)
  const visible = sidebar ?? !compact
  useEffect(() => {
    const observer = new ResizeObserver((entries) =>
      setCompact(entries[0]!.contentRect.width < 690),
    )
    observer.observe(frame.current!)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    let live = true
    import('./codeSyntax.ts')
      .then(({ sourceFiles }) => {
        if (live) setFiles(sourceFiles(code))
      })
      .catch(() => {
        if (live) {
          setUnavailable(true)
          setFiles([{ name: 'app.js', language: 'js', raw: code, origin: 1 }])
        }
      })
    return () => {
      live = false
    }
  }, [code])
  useEffect(() => {
    if (!file) return
    let live = true
    setSelected(1)
    setExpanded([])
    setCopied('')
    import('./codeSyntax.ts')
      .then((s) => s.listing(file, raw))
      .then((next) => {
        if (live) setListing(next)
      })
      .catch(() => {
        if (live) setListing({ ...empty, text: file.raw, fallback: true })
      })
    return () => {
      live = false
    }
  }, [file, raw])
  const jump = /^:\d+$/.test(query) ? Number(query.slice(1)) : 0
  const { result, matches } = useMemo(
    () =>
      rows(
        listing ?? empty,
        search && !jump ? query : '',
        expanded,
        (n) =>
          setExpanded((list) => (list.includes(n) ? list.filter((v) => v !== n) : [...list, n])),
        search,
      ),
    [listing, search, jump, query, expanded],
  )
  const select = (n: number) => {
    const item = source.current?.querySelector<HTMLElement>('[data-line="' + n + '"]')
    if (!item) return
    setSelected(n)
    if (search)
      setExpanded((old) => [
        ...new Set([
          ...old,
          ...(listing?.folds ?? []).filter((f) => f.first < n && n < f.last).map((f) => f.first),
        ]),
      ])
    item.scrollIntoView({ block: 'center', inline: 'nearest' })
  }
  useEffect(() => {
    const node = source.current?.querySelector<HTMLElement>('[data-line="' + selected + '"]')
    node?.classList.add('currentLine')
    return () => node?.classList.remove('currentLine')
  }, [selected, listing, query, search, expanded])
  useEffect(() => {
    if (search && query) select(jump || matches[0] || 0)
  }, [query, search, listing])
  const find = (direction = 1) => {
    if (jump) return select(jump)
    if (!matches.length) return
    const i = matches.indexOf(selected)
    select(matches[(i + direction + matches.length) % matches.length]!)
  }
  const openSearch = (goto = false) => {
    setSearch(true)
    if (goto) setQuery(':')
    requestAnimationFrame(() => {
      field.current?.focus()
      if (!goto) field.current?.select()
    })
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.target instanceof HTMLTextAreaElement
      )
        return
      const key = event.key.toLowerCase()
      if (
        (key === 'f' || key === 'g') &&
        frame.current?.getClientRects().length &&
        !document.querySelector('dialog[open]')
      ) {
        event.preventDefault()
        openSearch(key === 'g')
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  function switchFile(index: number) {
    if (compact) setSidebar(false)
    if (active === index) return
    setListing(undefined)
    setActive(index)
  }
  async function copyView() {
    if (!listing) return
    try {
      await navigator.clipboard.writeText(listing.text)
      setCopied('已复制视图')
    } catch {
      setCopied('请手动复制')
    }
    setTimeout(() => setCopied(''), 1800)
  }
  const fileEntry = (item: SourceFile, index: number) => (
    <button
      key={item.name}
      aria-pressed={index === active}
      onClick={() => switchFile(index)}
      title={index ? '内嵌片段 · app.js 第 ' + item.origin + ' 行' : '应用源码'}
    >
      <Badge file={item} />
      {item.name}
    </button>
  )
  return (
    <div
      ref={frame}
      className={'codeReader' + (compact ? ' compact' : '')}
      data-view={listing ? (raw || listing.fallback ? 'raw' : 'pretty') : 'loading'}
    >
      {visible && (
        <div className="sourceTree">
          <div className="treeTitle">
            文件浏览器
            {compact && <Tool name="close" label="收起文件" press={() => setSidebar(false)} />}
          </div>
          <div className="treeScroll">
            <details open>
              <summary>应用源码</summary>
              {files.slice(0, 1).map(fileEntry)}
            </details>
            {files.length > 1 && (
              <details open>
                <summary>内嵌片段</summary>
                {files.slice(1).map((f, i) => fileEntry(f, i + 1))}
              </details>
            )}
            {!!listing?.symbols.length && (
              <details className="symbolTree" open>
                <summary>大纲</summary>
                {listing.symbols.map(({ label, line }, i) => (
                  <button
                    key={i}
                    title={label}
                    onClick={() => {
                      select(line)
                      if (compact) setSidebar(false)
                    }}
                  >
                    <i>{file?.language === 'js' ? 'ƒ' : '§'}</i>
                    <span>{label}</span>
                    <em>{line}</em>
                  </button>
                ))}
              </details>
            )}
          </div>
        </div>
      )}
      <div className="sourceBody">
        <div className="fileStrip">
          <Tool
            name="files"
            label="文件浏览器"
            press={() => setSidebar(!visible)}
            active={visible}
          />
          <div className="fileTabs">{files.map(fileEntry)}</div>
        </div>
        <div className="sourceActions">
          <div className="sourceModes">
            <button
              aria-pressed={!raw}
              onClick={() => {
                if (raw) {
                  setListing(undefined)
                  setRaw(false)
                }
              }}
            >
              格式化
            </button>
            <button
              aria-pressed={raw}
              onClick={() => {
                if (!raw) {
                  setListing(undefined)
                  setRaw(true)
                }
              }}
            >
              原文
            </button>
          </div>
          <span className="filePath">
            {active ? '内嵌于 app.js · ' + file?.origin + ' 行' : '只读'}
          </span>
          <div className="sourceButtons">
            <Tool
              name="find"
              label="查找代码"
              press={() => (search ? setSearch(false) : openSearch())}
              active={search}
            />
            <Tool name="wrap" label="自动换行" press={() => setWrap(!wrap)} active={wrap} />
            <button
              aria-label="复制当前视图"
              title="复制当前视图"
              onClick={() => void copyView()}
              disabled={!listing}
            >
              <Icon name="doc" />
            </button>
          </div>
        </div>
        {search && (
          <div className="sourceSearch">
            <input
              ref={field}
              aria-label="查找代码或跳转行号"
              placeholder="查找代码或输入 :行号"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') find(e.shiftKey ? -1 : 1)
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setSearch(false)
                  source.current?.focus()
                }
              }}
            />
            <output>
              {jump
                ? jump <= result.length
                  ? '行 ' + jump
                  : '超出范围'
                : query
                  ? matches.indexOf(selected) + 1 + ' / ' + matches.length + ' 行'
                  : ''}
            </output>
            <Tool name="prev" label="上一个匹配行" press={() => find(-1)} />
            <Tool name="next" label="下一个匹配行" press={() => find()} />
            <Tool name="close" label="关闭查找" press={() => setSearch(false)} />
          </div>
        )}
        {listing ? (
          <pre
            aria-label="只读代码"
            ref={source}
            tabIndex={0}
            className={wrap ? '' : 'unwrapped'}
            onClick={(e) => {
              const row = (e.target as Element).closest<HTMLElement>('.sourceRow')
              if (row) setSelected(Number(row.dataset.line))
            }}
          >
            {result}
          </pre>
        ) : (
          <div className="reading">正在整理源码…</div>
        )}
        <div className="sourceStatus">
          <span>
            {copied ||
              (unavailable || listing?.fallback
                ? '已回退至原文'
                : file
                  ? { js: 'JavaScript', css: 'CSS', html: 'HTML' }[file.language]
                  : '')}
          </span>
          <button title="跳转行号" onClick={() => openSearch(true)}>
            第 {selected} 行 / 共 {result.length} 行
          </button>
        </div>
      </div>
    </div>
  )
}
