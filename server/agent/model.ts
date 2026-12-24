import { definitions, parseToolCall } from './tools.ts'
import { ensure, identifier, record, strictJSON, text, Fault } from './guard.ts'

export interface Model {
  readonly model: string
  send(serialized: string, signal: AbortSignal): Promise<string>
}
export type Usage = { input: number; output: number; total: number }
export type Call = {
  type: 'function_call'
  call_id: string
  name: string
  arguments: string
  id?: string
  status?: 'completed'
}
const limit = 512 * 1024

/** Server-only non-streaming transport. No endpoint or credential is ever derived from a run. */
export function responsesModel(
  config: { endpoint: string; model: string; key: string },
  transport: typeof fetch = fetch,
): Model {
  const endpoint = new URL(config.endpoint)
  ensure(
    endpoint.protocol === 'https:' &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash &&
      !/(^|\.)localhost$|^127\.|^\[::1\]$/i.test(endpoint.hostname) &&
      text(config.key) &&
      text(config.model, 128),
    'CONFIG',
  )
  if (/\/v1\/?$/.test(endpoint.pathname))
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/responses'
  ensure(endpoint.pathname.endsWith('/responses'), 'CONFIG')
  const { model, key } = config
  return {
    model,
    async send(body, signal) {
      try {
        ensure(!body.includes(key), 'CREDENTIAL')
        const response = await transport(endpoint.href, {
          method: 'POST',
          body,
          signal,
          redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        })
        if (
          !response.ok ||
          !response.body ||
          response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
            'application/json'
        ) {
          await response.body?.cancel()
          throw new Fault('UPSTREAM_HTTP')
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder('utf-8', { fatal: true })
        let raw = '',
          size = 0
        try {
          while (true) {
            const chunk = await reader.read()
            if (chunk.done) break
            size += chunk.value.byteLength
            ensure(size <= limit, 'RESPONSE_SIZE')
            raw += decoder.decode(chunk.value, { stream: true })
          }
          raw += decoder.decode()
          ensure(!raw.includes(key), 'CREDENTIAL')
          return raw
        } finally {
          await reader.cancel()
        }
      } catch (error) {
        throw error instanceof Fault ? error : new Fault('UPSTREAM_UNKNOWN')
      }
    },
  }
}

/** Validate envelope attribution and token accounting independently of the selected tool. */
export function envelope(raw: string, model: string) {
  ensure(typeof raw === 'string' && Buffer.byteLength(raw) <= limit, 'RESPONSE_SIZE')
  const data = strictJSON(raw)
  ensure(record(data) && identifier(data.id) && data.model === model, 'ATTRIBUTION')
  ensure(record(data.usage), 'USAGE_UNKNOWN')
  const { input_tokens: input, output_tokens: output, total_tokens: total } = data.usage
  ensure(
    typeof input === 'number' &&
      typeof output === 'number' &&
      typeof total === 'number' &&
      [input, output, total].every((n) => Number.isSafeInteger(n) && n > 0) &&
      input + output === total &&
      total > 0,
    'USAGE_UNKNOWN',
  )
  return { data, usage: { input, output, total }, id: data.id }
}

/** Keep only local labels and counts. Never log provider text, arguments, identifiers or arbitrary keys. */
export function responseShape(data: Record<string, unknown>) {
  const output = Array.isArray(data.output) ? data.output : []
  const status = data.status
  const reason = record(data.incomplete_details) ? data.incomplete_details.reason : null
  const counts = { calls: 0, messages: 0, reasoning: 0, other: 0 }
  for (const item of output) {
    const type = record(item) && item.type
    if (type === 'function_call') counts.calls++
    else if (type === 'message') counts.messages++
    else if (type === 'reasoning') counts.reasoning++
    else counts.other++
  }
  return {
    status:
      status === 'completed' || status === 'incomplete' || status === 'failed' ? status : 'other',
    incomplete:
      reason === 'max_output_tokens' || reason === 'content_filter'
        ? reason
        : reason == null
          ? null
          : 'other',
    ...counts,
  }
}

/** Accept inert sequence numbers only. Do not forward provider-specific metadata to the next request. */
function stripIndex(raw: Record<string, unknown>) {
  const item = { ...raw }
  for (const field of ['index', 'output_index']) {
    if (!Object.hasOwn(item, field)) continue
    const n = item[field]
    ensure(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0, 'ITEM_METADATA')
    delete item[field]
  }
  return item
}

export type ToolProtocol = {
  definitions: readonly { name: string }[]
  parseToolCall: (call: Call, finishOnly: boolean) => unknown
}

/** Consume exactly one native action. Text and summaries cannot become history, actions or evidence. */
export function decode(
  data: Record<string, unknown>,
  seen: ReadonlySet<string> = new Set(),
  protocol: ToolProtocol = { definitions, parseToolCall },
): { call: Call; items: unknown[] } {
  ensure(!data.error, 'PROVIDER_ERROR')
  ensure(!data.refusal, 'REFUSAL')
  ensure(
    !['choices', 'tool_calls', 'function_call', 'message', 'actions'].some((k) =>
      Object.hasOwn(data, k),
    ),
    'MIXED_PROTOCOL',
  )
  ensure(data.output_text == null || typeof data.output_text === 'string', 'INVALID_TEXT')
  ensure(Array.isArray(data.output), 'INVALID_OUTPUT')
  const reason = record(data.incomplete_details) && data.incomplete_details.reason
  ensure(reason !== 'content_filter', 'CONTENT_FILTER')
  const cut = data.status === 'incomplete' && reason === 'max_output_tokens'
  ensure(cut || (data.status === 'completed' && !data.incomplete_details), 'RESPONSE_STATUS')
  const calls: Call[] = []
  const ids = new Set<string>()
  const items: unknown[] = []
  for (const raw of data.output) {
    ensure(record(raw), 'INVALID_ITEM')
    ensure(!raw.refusal, 'REFUSAL')
    ensure(!raw.error, 'PROVIDER_ERROR')
    ensure(
      !['actions', 'tool_calls', 'function_call'].some((k) => Object.hasOwn(raw, k)),
      'MIXED_PROTOCOL',
    )
    if (raw.type === 'reasoning') {
      ensure(
        !['call_id', 'arguments', 'tool_call'].some((k) => Object.hasOwn(raw, k)),
        'MIXED_PROTOCOL',
      )
      // Only a valid opaque continuation preceding its call can enter history.
      // A provider's optional narration, indices and summary layout have no execution semantics.
      if (
        !calls.length &&
        identifier(raw.id) &&
        text(raw.encrypted_content, limit) &&
        (raw.status == null || raw.status === 'completed')
      ) {
        items.push({
          type: 'reasoning',
          id: raw.id,
          summary: [],
          encrypted_content: raw.encrypted_content,
        })
      }
      continue
    }
    const item = stripIndex(raw)
    if (item.type === 'message') {
      ensure(
        item.role === 'assistant' && Array.isArray(item.content) && item.content.length > 0,
        'INVALID_MESSAGE',
      )
      for (const part of item.content) {
        ensure(record(part) && part.type !== 'refusal' && !part.refusal, 'REFUSAL')
        ensure(part.type === 'output_text' && typeof part.text === 'string', 'INVALID_MESSAGE')
      }
      ensure(cut || item.status === undefined || item.status === 'completed', 'ITEM_STATUS')
      continue
    }
    ensure(item.type === 'function_call', 'UNSUPPORTED_ITEM')
    ensure(
      Object.keys(item).every((k) =>
        ['type', 'id', 'call_id', 'name', 'arguments', 'status'].includes(k),
      ),
      'CALL_FIELDS',
    )
    ensure(
      identifier(item.name) &&
        identifier(item.call_id) &&
        (item.id === undefined || identifier(item.id)),
      'CALL_ID',
    )
    ensure(!seen.has(item.call_id) && !ids.has(item.call_id), 'REPLAY')
    ids.add(item.call_id)
    ensure(
      protocol.definitions.some((d) => d.name === item.name),
      'DENIED',
    )
    ensure(cut || item.status === undefined || item.status === 'completed', 'ITEM_STATUS')
    ensure(cut || text(item.arguments, limit), 'CALL_ARGUMENTS')
    calls.push(item as Call)
  }
  ensure(!cut, 'OUTPUT_LIMIT')
  ensure(calls.length, 'NO_CALL')
  if (calls.length > 1) {
    for (const call of calls) protocol.parseToolCall(call, false)
    throw new Fault('MULTIPLE_CALLS')
  }
  const call = calls[0]!
  return { call, items: [...items, call] }
}
