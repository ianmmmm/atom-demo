import { parser as js } from '@lezer/javascript'
import { parser as css } from '@lezer/css'
import { parser as markup, configureNesting } from '@lezer/html'
import { classHighlighter, highlightTree } from '@lezer/highlight'
import { format } from 'prettier/standalone'
import babel from 'prettier/plugins/babel'
import estree from 'prettier/plugins/estree'
import htmlPlugin from 'prettier/plugins/html'
import postcss from 'prettier/plugins/postcss'

type Language = 'js' | 'html' | 'css'
export type SourceFile = { name: string; language: Language; raw: string; origin: number }
export type Part = { start: number; stop: number; style: string }
export type Listing = {
  text: string
  parts: Part[]
  symbols: { label: string; line: number }[]
  folds?: { first: number; last: number; language: string }[]
  fallback?: boolean
}
type Embedded = { start: number; stop: number; template: boolean; language: 'html' | 'css' }
const html = markup.configure({ wrap: configureNesting([{ tag: 'style', parser: css }]) })
const parsers = { js, html, css }
const modes = { js: 'babel', html: 'html', css: 'css' }

/** Extract bounded, literal-only views. Never evaluate interpolation or inject markup into the desk. */
function embedded(text: string, tree = js.parse(text)) {
  const regions: Embedded[] = []
  tree.iterate({
    enter(n) {
      if (n.name !== 'TemplateString' && n.name !== 'String') return
      const raw = text.slice(n.from + 1, n.to - 1)
      if (raw.length < 8 || regions.length >= 48) return false
      const markup = /^\s*<(?:!doctype\s|[a-z][\w-]*[\s/>])/i.test(raw)
      if (markup || /^\s*[^{}<>]{1,100}\{[^{}]*:[^{}]+\}/.test(raw)) {
        regions.push({
          start: n.from + 1,
          stop: n.to - 1,
          language: markup ? 'html' : 'css',
          template: n.name === 'TemplateString',
        })
      }
      return false
    },
  })
  return regions
}

/** The first entry is the exact source. All other entries are virtual views into the same string. */
export function sourceFiles(code: string): SourceFile[] {
  const files: SourceFile[] = [{ name: 'app.js', language: 'js', raw: code, origin: 1 }]
  const count = { html: 0, css: 0 }
  function add(language: 'html' | 'css', start: number, stop: number) {
    const raw = code.slice(start, stop)
    if (!raw.trim() || files.length >= 50) return
    const n = ++count[language]
    files.push({
      language,
      name: (language === 'html' ? 'index' : 'styles') + (n === 1 ? '' : '-' + n) + '.' + language,
      raw,
      origin: code.slice(0, start).split(/\r\n?|\n/).length,
    })
  }
  for (const r of embedded(code)) {
    add(r.language, r.start, r.stop)
    if (r.language === 'html')
      markup.parse(code.slice(r.start, r.stop)).iterate({
        enter(n) {
          if (n.name === 'StyleText') add('css', r.start + n.from, r.start + n.to)
        },
      })
  }
  return files
}

/** Mark template literals for Prettier's embedded language parsers in the display copy only. */
async function pretty(file: SourceFile): Promise<string> {
  let source = file.raw
  if (file.language === 'js') {
    for (const r of embedded(source).reverse()) {
      if (!r.template) continue
      const before = source.slice(0, r.start - 1)
      if (!/[=(:,]\s*$/.test(before)) continue
      source = before + '/* ' + r.language.toUpperCase() + ' */ ' + source.slice(r.start - 1)
    }
  }
  const result = await format(source, {
    parser: modes[file.language],
    plugins: [babel, estree, htmlPlugin, postcss],
    semi: false,
    singleQuote: true,
    printWidth: 84,
    tabWidth: 2,
    htmlWhitespaceSensitivity: 'ignore',
  })
  return result
    .trimEnd()
    .replace(/\/\* (CSS|HTML) \*\/ (?=`)/g, (match) => (file.raw.includes(match) ? match : ''))
}

/** Build a line-addressable, inert listing. On parse errors the original bytes remain available. */
export async function listing(file: SourceFile, raw: boolean): Promise<Listing> {
  let text = file.raw,
    fallback = false
  if (!raw)
    try {
      text = await pretty(file)
    } catch {
      fallback = true
    }
  const tree = parsers[file.language].parse(text)
  const regions = file.language === 'js' ? embedded(text, tree) : []
  const folds: NonNullable<Listing['folds']> = []
  const fold = (start: number, stop: number, language: string) => {
    if (raw || fallback || folds.length >= 48) return
    const first = text.slice(0, start).split('\n').length
    const last = first + text.slice(start, stop).split('\n').length - 1
    if (last - first >= 8 && first > (folds.at(-1)?.last ?? 0))
      folds.push({ first, last, language })
  }
  const parts: Part[] = []
  let i = 0
  highlightTree(tree, classHighlighter, (start, stop, style) => {
    while (i < regions.length && regions[i]!.stop <= start) i++
    const region = regions[i]
    if (!region || region.start >= stop) parts.push({ start, stop, style })
  })
  for (const r of regions) {
    fold(r.start, r.stop, r.language.toUpperCase())
    highlightTree(
      parsers[r.language].parse(text.slice(r.start, r.stop)),
      classHighlighter,
      (a, b, style) => {
        parts.push({ start: a + r.start, stop: b + r.start, style })
      },
    )
  }
  parts.sort((a, b) => a.start - b.start)
  const symbols: Listing['symbols'] = []
  if (file.language === 'html')
    markup.parse(text).iterate({
      enter(n) {
        if (n.name === 'StyleText') fold(n.from, n.to, 'CSS')
      },
    })
  let offset = 0,
    line = 1
  tree.iterate({
    enter(n) {
      if (symbols.length >= 120) return false
      const node = n.node
      const owner = node.parent?.name
      const fn =
        n.name === 'VariableDefinition' &&
        (owner === 'FunctionDeclaration' || node.nextSibling?.nextSibling?.name === 'ArrowFunction')
      if (
        !fn &&
        !(n.name === 'PropertyDefinition' && owner === 'MethodDeclaration') &&
        !(n.name === 'TagName' && ['OpenTag', 'SelfClosingTag'].includes(owner ?? '')) &&
        !(file.language === 'css' && (n.name === 'ClassSelector' || n.name === 'IdSelector'))
      )
        return
      const label = text.slice(n.from, n.to)
      line += text.slice(offset, n.from).split(/\r\n?|\n/).length - 1
      offset = n.from
      if (label && !symbols.some((s) => s.label === label && s.line === line))
        symbols.push({ label, line })
    },
  })
  return { text, parts, symbols, fallback, folds }
}
