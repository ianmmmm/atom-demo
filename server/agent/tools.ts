import { randomUUID } from 'node:crypto'
import { Ajv } from 'ajv'
import { parse } from 'acorn'
import { wrap, SHELL_VERSION } from '../../shared/contracts.ts'
import {
  digest,
  displayMessage,
  ensure,
  Fault,
  record,
  sensitive,
  strictJSON,
  text,
} from './guard.ts'
import type { Call } from './model.ts'

type Result = Record<string, unknown>
type Draft = { ref: string; hash: string; code: string; failed: boolean; checked?: Result }
export type Evidence = {
  ref: string
  hash: string
  instanceId: string
  probeId: string
  shell: string
  policy: string
}
export type Answer = {
  outcome: 'clarify' | 'unsupported'
  reason: string
  message: string
  source: 'Agent' | 'platform'
  canDemo: boolean
}
export type End = {
  reason: 'delivery_requested' | 'unverified' | 'answered' | 'stopped'
  answer?: Answer
  delivery?: Evidence
  detail?: string
}
export type Effect =
  | { kind: 'result'; value: Result; repeated?: boolean }
  | { kind: 'probe'; draft: Draft }
  | { kind: 'end'; end: End }
type Handler = (tools: Toolbox, args: Record<string, unknown>) => Effect
const ajv = new Ajv({ strict: true, ownProperties: true })
const string = { type: 'string', minLength: 1 }
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] })
const line = nullable({ type: 'integer', minimum: 1, maximum: 65536 })
function tool(name: string, description: string, properties: object, execute: Handler) {
  const parameters = {
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  }
  return {
    definition: { type: 'function', name, description, parameters, strict: true },
    validate: ajv.compile(parameters),
    execute,
  }
}

const registry = [
  tool(
    'read_context',
    '读取外壳或当前草稿。行号从 1 开始，整段传两个 null。结果可能截断。',
    { section: { type: 'string', enum: ['runtime', 'draft'] }, startLine: line, endLine: line },
    (t, a) => t.read(a),
  ),
  tool(
    'write_candidate',
    '暂存完整 JavaScript 函数体。首稿 base 为 null，后续引用当前草稿。新稿使旧证据失效。',
    { base: nullable(string), code: string },
    (t, a) => t.write(a),
  ),
  tool(
    'check_candidate',
    '仅查当前稿。static 只查语法与策略。startup 含强制检查和空环境启动，不验证业务。',
    { ref: string, mode: { type: 'string', enum: ['static', 'startup'] } },
    (t, a) => t.check(a),
  ),
  tool(
    'finish',
    '结束本轮任务。ready 须有当前稿启动通过，ref 指向当前稿，reason、message 为空。其他 ref 为空。clarify 使用 missing_goal 或 missing_behavior，unsupported 使用 shared_service、external_action、sensitive_input 或 unclear，二者提供纯文本 message。stopped 用其余原因，message 为空。',
    {
      outcome: { type: 'string', enum: ['ready', 'clarify', 'unsupported', 'stopped'] },
      ref: nullable(string),
      reason: nullable({
        type: 'string',
        enum: [
          'missing_goal',
          'missing_behavior',
          'shared_service',
          'external_action',
          'sensitive_input',
          'unclear',
          'cannot_repair',
          'insufficient_context',
          'budget',
          'other',
        ],
      }),
      message: nullable(string),
    },
    (t, a) => t.finish(a),
  ),
]
export const definitions = registry.map((t) => t.definition)
const runtime =
  '空 DOM 元素 root 已挂载。以严格模式运行完整 JavaScript 函数体。可使用原生 DOM、样式、localStorage 和本地表单。禁止外发、跳转、注入脚本、访问父窗口或动态求值。'
const done = (value: Result, repeated = false): Effect => ({ kind: 'result', value, repeated })

/** Report only a fixed rule name and source position. Never log source fragments. */
export class PolicyFault extends Fault {
  constructor(
    readonly rule: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super('POLICY')
  }
}

/** Match a static property name only. Computed expressions still need a full traversal. */
function memberName(node: Record<string, unknown>): string | undefined {
  if (node.type !== 'MemberExpression' || !record(node.property)) return
  const key = node.property
  if (!node.computed && key.type === 'Identifier' && typeof key.name === 'string') return key.name
  if (node.computed && key.type === 'Literal' && typeof key.value === 'string') return key.value
}

/** Parse the exact wrapper without evaluating it. This is a preflight; CSP and origin isolation remain mandatory. */
function inspect(code: string): Result {
  let tree
  try {
    tree = parse(wrap(code), { ecmaVersion: 'latest', locations: true })
  } catch (error) {
    const loc = (error as { loc?: { line: number; column: number } }).loc
    const pos =
      loc && loc.line > 3 && loc.line <= 3 + code.split(/\r\n?|\n|\u2028|\u2029/).length
        ? { line: loc.line - 3, column: loc.column + 1 }
        : {}
    return {
      ok: false,
      diagnostic: 'SYNTAX_ERROR',
      ...pos,
      checked: ['syntax'],
      skipped: ['policy', 'startup', 'business'],
    }
  }
  const first = tree.body[0]
  const validWrapper =
    tree.body.length === 1 &&
    first?.type === 'ExpressionStatement' &&
    first.expression.type === 'CallExpression' &&
    first.expression.callee.type === 'FunctionExpression' &&
    first.expression.callee.end === wrap(code).lastIndexOf('}') + 1
  if (!validWrapper) throw new PolicyFault('wrapper')
  const queue: unknown[] = [tree]
  const forbidden = new Set([
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'sendBeacon',
    'Worker',
    'SharedWorker',
    'importScripts',
    'eval',
    'Function',
    'parent',
    'top',
    'opener',
    'postMessage',
    'open',
    'location',
    'serviceWorker',
  ])
  while (queue.length) {
    const node = queue.pop()
    if (Array.isArray(node)) {
      for (const child of node) queue.push(child)
      continue
    }
    if (!record(node)) continue
    // A CSS position write does not read the top browsing context. Visit both operands,
    // skipping only the terminal property token, never the expression providing the style.
    if (
      node.type === 'AssignmentExpression' &&
      node.operator === '=' &&
      record(node.left) &&
      memberName(node.left) === 'top' &&
      record(node.left.object) &&
      memberName(node.left.object) === 'style'
    ) {
      queue.push(node.left.object, node.right)
      continue
    }
    if (node.computed && memberName(node) === 'top' && record(node.property)) {
      const start = (node.property.loc as { start: { line: number; column: number } }).start
      throw new PolicyFault('top', start.line - 3, start.column + 1)
    }
    if (
      node.type === 'ImportExpression' ||
      (node.type === 'Identifier' && forbidden.has(String(node.name)))
    ) {
      const start = (node.loc as { start: { line: number; column: number } }).start
      const rule = node.type === 'ImportExpression' ? 'import' : String(node.name)
      throw new PolicyFault(rule, start.line - 3, start.column + 1)
    }
    for (const value of Object.values(node))
      if (value && typeof value === 'object') queue.push(value)
  }
  return { ok: true, checked: ['syntax', 'policy'], skipped: ['startup', 'business'] }
}

/** One toolbox per Run. Draft references cannot outlive it or grant access to project storage. */
export class Toolbox {
  private draft?: Draft
  private evidence?: Evidence
  private writes = 0
  private results = new Map<string, Result>()
  private cacheKey = ''
  constructor(
    private readonly canClarify: boolean,
    private readonly demo: boolean,
  ) {}

  state(remaining: number) {
    return {
      remaining,
      finishOnly: remaining === 1,
      writesLeft: 2 - this.writes,
      ref: this.draft?.ref ?? null,
      canClarify: this.canClarify,
      scope: this.demo ? 'local_demo' : 'local',
      startupPassed: !!this.evidence,
      minKeep: !this.draft || this.draft.failed ? null : this.evidence ? 1 : 2,
      minReplace: this.writes < 2 ? 3 : null,
      businessVerified: false,
    }
  }
  dispatch(call: Call, finishOnly: boolean): Effect {
    const { entry, args } = parseToolCall(call, finishOnly)
    const normalized = entry.definition.parameters.required.map((k) => args[k])
    this.cacheKey = JSON.stringify([call.name, this.draft?.ref, normalized])
    const prior = this.results.get(this.cacheKey)
    if (prior) return done(prior, true)
    const effect = entry.execute(this, args)
    if (effect.kind === 'result') this.results.set(this.cacheKey, effect.value)
    return effect
  }
  read({ section, startLine, endLine }: Result): Effect {
    ensure((startLine === null) === (endLine === null), 'RANGE')
    if (section === 'draft' && !this.draft) return done({ ok: false, diagnostic: 'NO_DRAFT' })
    const lines = (section === 'runtime' ? runtime : this.draft!.code).split(
      /\r\n?|\n|\u2028|\u2029/,
    )
    const start = Number(startLine ?? 1),
      end = Number(endLine ?? lines.length)
    ensure(start <= end, 'RANGE')
    if (start > lines.length)
      return done({ ok: false, diagnostic: 'OUT_OF_RANGE', totalLines: lines.length })
    const take = lines.slice(start - 1, Math.min(start + 119, end)).join('\n')
    const bytes = Buffer.from(take)
    let size = Math.min(bytes.length, 8192)
    while (size < bytes.length && (bytes[size]! & 192) === 128) size--
    const fragment = bytes.subarray(0, size).toString()
    const last = start + fragment.split('\n').length - 1
    return done({
      section,
      ref: section === 'draft' ? this.draft!.ref : null,
      startLine: start,
      endLine: last,
      totalLines: lines.length,
      text: fragment,
      truncated: size < bytes.length || last < end,
    })
  }
  write({ base, code }: Result): Effect {
    ensure(base === (this.draft?.ref ?? null), 'STALE_REF')
    ensure(text(code, 65536) && Buffer.byteLength(code) <= 65536, 'SOURCE_SIZE')
    ensure(!sensitive(code), 'CREDENTIAL')
    const unchanged = code === this.draft?.code
    if (!unchanged) {
      ensure(this.writes < 2, 'WRITE_LIMIT')
      this.writes++
      this.results.clear()
      this.evidence = undefined
      this.draft = { ref: randomUUID(), code, hash: digest(code), failed: false }
    }
    return done(
      { ref: this.draft!.ref, bytes: Buffer.byteLength(code), changed: !unchanged },
      unchanged,
    )
  }
  check({ ref, mode }: Result): Effect {
    const draft = this.draft
    ensure(draft && draft.ref === ref, 'STALE_REF')
    const preflight = (draft.checked ??= inspect(draft.code))
    if (!preflight.ok) draft.failed = true
    if (!preflight.ok || mode === 'static') return done({ ref, mode, ...preflight })
    return { kind: 'probe', draft }
  }
  /** Attach a single observation to the pending call; never include page text or browser identifiers. */
  settle(evidence: Evidence, result: string): Result {
    ensure(
      this.draft?.ref === evidence.ref &&
        this.draft.hash === evidence.hash &&
        evidence.shell === SHELL_VERSION,
      'STALE_REF',
    )
    const ok = result === 'ok'
    this.draft.failed = !ok
    this.evidence = ok ? evidence : undefined
    const value = {
      ref: evidence.ref,
      mode: 'startup',
      scope: 'empty',
      ok,
      diagnostic: ok ? null : result,
      checked: ['syntax', 'policy', 'startup'],
      skipped: ['business'],
    }
    this.results.set(this.cacheKey, value)
    return value
  }
  finish({ outcome, ref, reason, message }: Result): Effect {
    if (outcome === 'ready') {
      ensure(reason === null && message === null, 'FINISH')
      if (this.draft && ref !== this.draft.ref) throw new Fault('STALE_REF')
      return {
        kind: 'end',
        end:
          this.evidence && ref === this.evidence.ref
            ? { reason: 'delivery_requested', delivery: this.evidence }
            : { reason: 'unverified' },
      }
    }
    ensure(ref === null && typeof reason === 'string', 'FINISH')
    if (outcome === 'stopped') {
      ensure(
        ['cannot_repair', 'insufficient_context', 'budget', 'other'].includes(reason) &&
          message === null,
        'FINISH',
      )
      return { kind: 'end', end: { reason: 'stopped', detail: reason } }
    }
    ensure(
      (outcome === 'clarify' &&
        this.canClarify &&
        ['missing_goal', 'missing_behavior'].includes(reason)) ||
        (outcome === 'unsupported' &&
          ['shared_service', 'external_action', 'sensitive_input', 'unclear'].includes(reason)),
      'FINISH',
    )
    ensure(typeof message === 'string', 'FINISH')
    const safe = displayMessage(message)
    return {
      kind: 'end',
      end: {
        reason: 'answered',
        answer: {
          outcome,
          reason,
          source: safe ? 'Agent' : 'platform',
          message: safe ?? '无法安全展示此次回复，请重新描述完整需求。',
          canDemo: !!safe && !this.demo && ['shared_service', 'external_action'].includes(reason),
        },
      },
    }
  }
}

/** Check the native tool name and strict argument schema without running a handler. */
export function parseToolCall(call: Call, finishOnly: boolean) {
  const entry = registry.find((t) => t.definition.name === call.name)
  ensure(entry && (!finishOnly || entry.definition.name === 'finish'), 'DENIED')
  const args = strictJSON(call.arguments)
  ensure(record(args) && entry.validate(args), 'INVALID_ARGUMENTS')
  return { entry, args }
}
