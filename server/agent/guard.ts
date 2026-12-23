import { createHash } from 'node:crypto'

export class Fault extends Error {
  constructor(
    readonly code: string,
    readonly http = 400,
  ) {
    super(code)
  }
}
export function ensure(ok: unknown, code = 'INVALID', http = 400): asserts ok {
  if (!ok) throw new Fault(code, http)
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
export const text = (s: unknown, max = 4096): s is string =>
  typeof s === 'string' && s.trim().length > 0 && s.length <= max && !/[\uD800-\uDFFF]/u.test(s)
export const identifier = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s)
export function fields(o: unknown, keys: string[]): asserts o is Record<string, unknown> {
  ensure(record(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k)))
}

/** Parse valid JSON, then scan original quoted keys (including escapes) before using any value. */
export function strictJSON(raw: string): unknown {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Fault('INVALID_JSON')
  }
  const stack: Set<string>[] = []
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const part = token[0]
    if (part === '{' || part === '[') {
      ensure(stack.length < 64, 'DEPTH')
      stack.push(new Set())
      continue
    }
    if (part === '}' || part === ']') {
      stack.pop()
      continue
    }
    let i = token.index + part.length
    while (/\s/.test(raw[i] ?? '')) i++
    const decoded: string = JSON.parse(part)
    ensure(!/[\uD800-\uDFFF]/u.test(decoded), 'UTF8')
    if (raw[i] !== ':') continue
    const keys = stack.at(-1)!
    ensure(
      !keys.has(decoded) && !['__proto__', 'constructor', 'prototype'].includes(decoded),
      'DUPLICATE_KEY',
    )
    keys.add(decoded)
  }
  return value
}

export function sensitive(value: string): boolean {
  return /(?:\b(?:sk|ghp|github_pat)[_-][\w-]{10,}|\bbearer\s+\S{6,}|-----BEGIN [\w ]*PRIVATE KEY|(?:api[_ -]?key|password|secret|token|密码|密钥)\s*['"]?\s*[:=]\s*['"]?[^\s'"]{5,})/iu.test(
    value,
  )
}
export function displayMessage(message: string): string | null {
  const folded = message.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '')
  if (
    !text(message, 1200) ||
    Array.from(message).length > 300 ||
    sensitive(message) ||
    /[\p{C}<>#\x60*[\]{}]|https?:|www\.|[a-z0-9-]+\.[a-z]{2,}|密码|密钥|口令|验证码|私钥|令牌|转账|授权|批准|同意|允许继续|已确认|确认通过|代为确认|站外|扫码|点击|访问链接|paste|apikey|password|token|secret|credential|approv|alreadyagreed|authoriz|consent|https?/iu.test(
      folded,
    ) ||
    /[\p{C}]/u.test(message)
  )
    return null
  return message
}
