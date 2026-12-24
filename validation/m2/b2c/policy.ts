import { isDeepStrictEqual } from 'node:util'
import { ensure, fields, record, text } from '../../../server/agent/guard.ts'
import type { Row } from '../../../server/execution/direct/execute.ts'
export const catalog = Object.freeze({
  todo1: '4434649bcbad76395985426084be07b586ecf158fb1f637701f442dab503e2e7',
  todo2: 'a6a8a44429436b18e34c9f036af64ee0bf784807661df661d9561899e6151678',
  book1: 'a7637a64310113c27fdda801cd2bb3ee2e452aed88713ab13eb772a80d746be5',
  book2: 'abef5d5159a417313e7808cc785e02ceac6a46708d26926bdb05ea9fa07b6a19',
})
export type Sample = keyof typeof catalog
export const isSample = (s: unknown): s is Sample =>
  typeof s === 'string' && Object.hasOwn(catalog, s)
export type Action =
  | { type: 'list' }
  | { type: 'add'; title: string }
  | { type: 'toggle' | 'read'; id: string }
const uuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s)

/** Reject instance selectors and non-sample operations before launching a process. */
export function parseAction(sample: Sample, raw: unknown): Action {
  ensure(record(raw))
  if (raw.type === 'list') {
    fields(raw, ['type'])
    return { type: 'list' }
  }
  if (raw.type === 'add') {
    fields(raw, ['type', 'title'])
    ensure(text(raw.title, 100) && !/[\u0000-\u001f]/.test(raw.title))
    return { type: 'add', title: raw.title.trim() }
  }
  fields(raw, ['type', 'id'])
  const type = sample.startsWith('todo') ? 'toggle' : 'read'
  ensure(raw.type === type && uuid(raw.id))
  return { type, id: raw.id }
}

/** Only publish the exact mutation requested. Never trust the worker to select a write target. */
export function verify(
  sample: Sample,
  before: Row[],
  action: Action,
  after: { rows: Row[]; value: unknown },
): Row[] {
  const next = structuredClone(before)
  if (action.type === 'add') {
    const id = after.rows.at(-1)?.id
    ensure(uuid(id) && !next.some((x) => x.id === id), 'ROW_ID')
    next.push({ id, title: action.title, [sample.startsWith('todo') ? 'done' : 'read']: false })
  } else if (action.type !== 'list') {
    const item = next.find((x) => x.id === action.id)
    ensure(item, 'CONFLICT', 409)
    if (action.type === 'read') item.read = true
    else item.done = !item.done
  }
  ensure(
    isDeepStrictEqual(after.rows, next) && isDeepStrictEqual(after.value, next),
    'BAD_RESULT',
    503,
  )
  return next
}
