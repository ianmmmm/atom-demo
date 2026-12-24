import {
  digest,
  ensure,
  fields,
  identifier,
  record,
  sensitive,
  text,
} from '../server/agent/guard.ts'

export function uuid(value: unknown): asserts value is string {
  ensure(
    typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value),
    'INVALID_ID',
  )
}

type Action = { goal: string } | { replyTo: string; answer: string } | { retryOf: string }
export type Submission = {
  projectId: string | null
  revision: number
  baseId: string | null
  requestId: string
  action: Action
  fingerprint: string
}

/** Reject browser-supplied history, role, execution results or model configuration. */
export function parseSubmission(raw: unknown): Submission {
  ensure(record(raw))
  const { projectId, revision, baseId, requestId } = raw
  const common = ['requestId', 'projectId', 'revision', 'baseId']
  ensure(
    identifier(requestId) &&
      typeof revision === 'number' &&
      Number.isSafeInteger(revision) &&
      revision >= 0,
  )
  if (projectId !== null) uuid(projectId)
  if (baseId !== null) uuid(baseId)
  ensure((revision === 0) === (baseId === null) && (projectId !== null || revision === 0))
  let action: Action
  if ('replyTo' in raw) {
    fields(raw, [...common, 'replyTo', 'answer'])
    uuid(raw.replyTo)
    ensure(projectId && text(raw.answer, 4096))
    action = { replyTo: raw.replyTo, answer: raw.answer }
  } else if ('retryOf' in raw) {
    fields(raw, [...common, 'retryOf'])
    uuid(raw.retryOf)
    ensure(projectId)
    action = { retryOf: raw.retryOf }
  } else {
    fields(raw, [...common, 'goal'])
    ensure(text(raw.goal, 4096))
    action = { goal: raw.goal }
  }
  const message = 'goal' in action ? action.goal : 'answer' in action ? action.answer : ''
  ensure(!message.includes('\0') && !requestId.includes('\0'))
  ensure(!sensitive(message) && !sensitive(requestId), 'CREDENTIAL')
  const fingerprint = digest(JSON.stringify([projectId, revision, baseId, action]))
  return { projectId, revision, baseId, requestId, action, fingerprint }
}
