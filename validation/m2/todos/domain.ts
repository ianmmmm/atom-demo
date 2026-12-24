export type Task = {
  id: string
  title: string
  done: boolean
  claimed: boolean
}
export type Snapshot = { revision: number; items: Task[] }
export const modes = ['current', 'history', 'trial'] as const
export type Mode = (typeof modes)[number]
export type Action =
  | { kind: 'add'; title: string }
  | { kind: 'toggle' | 'delete' | 'claim'; id: string }
export type Write = { id: string; revision: number; action: Action }
export type View = {
  mode: Mode
  state: Snapshot
  busy: boolean
  error: string
  retry: boolean
}
export const uuid = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    v,
  )
export class Problem extends Error {
  constructor(
    public status: number,
    code: string,
  ) {
    super(code)
  }
}
/** Validate and normalize the operation before comparing idempotency keys. */
export function decode(input: unknown): Write {
  if (
    input &&
    typeof input === 'object' &&
    'id' in input &&
    uuid(input.id) &&
    'revision' in input &&
    typeof input.revision === 'number' &&
    Number.isSafeInteger(input.revision) &&
    input.revision >= 0 &&
    'action' in input &&
    input.action &&
    typeof input.action === 'object' &&
    'kind' in input.action
  ) {
    const { id, revision, action: a } = input
    if (
      a.kind === 'add' &&
      'title' in a &&
      typeof a.title === 'string' &&
      a.title.trim() &&
      a.title.length <= 100
    )
      return { id, revision, action: { kind: a.kind, title: a.title.trim() } }
    if (
      (a.kind === 'toggle' || a.kind === 'delete' || a.kind === 'claim') &&
      'id' in a &&
      uuid(a.id)
    )
      return { id, revision, action: { kind: a.kind, id: a.id } }
  }
  throw new Problem(400, 'INVALID')
}
/** Produce a new snapshot. Call under a project lock for official writes. */
export function change(s: Snapshot, w: Write): Snapshot {
  if (s.revision !== w.revision) throw new Problem(409, 'CONFLICT')
  const a = w.action,
    items = s.items.slice()
  if (a.kind === 'add') {
    if (items.length >= 80) throw new Problem(422, 'LIMIT')
    items.unshift({ id: w.id, title: a.title, claimed: false, done: false })
  } else {
    const i = items.findIndex((t) => t.id === a.id),
      t = items[i]
    if (!t || (a.kind === 'claim' && t.claimed))
      throw new Problem(409, 'CONFLICT')
    if (a.kind === 'delete') items.splice(i, 1)
    else
      items[i] =
        a.kind === 'claim' ? { ...t, claimed: true } : { ...t, done: !t.done }
  }
  return { revision: s.revision + 1, items }
}
