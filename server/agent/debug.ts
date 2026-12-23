import { record, sensitive, strictJSON } from './guard.ts'

type Json = Record<string, unknown>
export type DebugTurn = {
  turn: number
  input: Json
  output?: Json
  policy?: { rule: string; line?: number; column?: number }
}
const hidden = '[已隐藏]'
const privateKey =
  /^(?:authorization|cookie|set-cookie|api[-_]?key|password|token|secret|access[-_]?token|refresh[-_]?token|encrypted_content|reasoning_content)$/i

/** Filter decoded tool arguments too. No transport headers or private reasoning enter this projection. */
function clean(value: unknown): unknown {
  if (typeof value === 'string')
    return sensitive(value.replace(/["']/g, '')) ||
      /(?:authorization|cookie|\bpassword|\bsecret|\btoken|api[-_]?key)\s*[:=]/i.test(
        value.replace(/["']/g, ''),
      )
      ? hidden
      : value
  if (Array.isArray(value)) return value.map(clean)
  if (!record(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, privateKey.test(k) ? hidden : clean(v)]),
  )
}

/** Expose the call as sent, replacing the argument string if it contains marked credentials. */
function projectItem(item: unknown, request = false): unknown {
  if (!record(item)) return hidden
  if (item.type === 'reasoning') return { type: 'reasoning', redacted: true }
  if (item.type === 'function_call') {
    const { call_id, name, status, id } = item
    let args = hidden
    if (typeof item.arguments === 'string') {
      try {
        const parsed = strictJSON(item.arguments)
        const safe = clean(parsed)
        args =
          JSON.stringify(parsed) === JSON.stringify(safe) ? item.arguments : JSON.stringify(safe)
      } catch {
        args = '[无法安全展示的参数]'
      }
    }
    return {
      ...(clean({ type: 'function_call', call_id, name, status, id }) as Json),
      arguments: args,
    }
  }
  if (request && item.type === 'function_call_output')
    return clean({ type: item.type, call_id: item.call_id, output: item.output })
  if (request && (item.role === 'user' || item.role === 'developer'))
    return clean({ role: item.role, content: item.content })
  if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
    return clean({
      type: item.type,
      role: item.role,
      content: item.content.map((p) =>
        record(p) && p.type === 'output_text' ? { type: p.type, text: p.text } : hidden,
      ),
    })
  }
  return { type: 'other', redacted: true }
}

/** Capture only the serialized request body. A debug failure must not alter the live model loop. */
export function debugInput(body: string): Json {
  try {
    const { input, ...options } = JSON.parse(body)
    return { ...options, input: input.map((item: unknown) => projectItem(item, true)) }
  } catch {
    return { unavailable: true }
  }
}

/** Only allowlisted provider fields are visible. Never return the raw response on a parse error. */
export function debugOutput(data: Json): Json {
  try {
    const { status, model, output_text, output, usage, incomplete_details } = data
    return {
      status: typeof status === 'string' ? clean(status) : undefined,
      model,
      usage: record(usage)
        ? {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            total_tokens: usage.total_tokens,
          }
        : undefined,
      incomplete_details:
        record(incomplete_details) && typeof incomplete_details.reason === 'string'
          ? { reason: clean(incomplete_details.reason) }
          : undefined,
      output_text: typeof output_text === 'string' ? clean(output_text) : undefined,
      output: Array.isArray(output) ? output.map((item) => projectItem(item)) : [],
    }
  } catch {
    return { unavailable: true }
  }
}
