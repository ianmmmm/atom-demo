import { createHash } from 'node:crypto'
import { deepStrictEqual } from 'node:assert'
import { readFileSync } from 'node:fs'
export type Task = { id: string; title: string; done: boolean }
export type Action =
  | { type: 'list' }
  | { type: 'add'; title: string }
  | { type: 'toggle'; id: string }
export type Package = { source: unknown; client: [string, string]; server: string; build: string }
export const digest = (data: string) => createHash('sha256').update(data).digest('hex')
export const manifest = JSON.parse(readFileSync('manifest.json', 'utf8')) as {
  template: unknown
  node: string
  client: string
  server: string
  source: string
}
export const release = digest(JSON.stringify(manifest))
export class Problem extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export function requireThat(ok: unknown, status = 400, message = 'INVALID'): asserts ok {
  if (!ok) throw new Problem(status, message)
}
export const uuid = (x: unknown): x is string =>
  typeof x === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(x)
/** Validate all bytes against the immutable A2 receipt before serving or importing any code. */
export function unpack(bytes: Buffer, expected = manifest): Package {
  requireThat(bytes.length <= 1048576, 503, 'ARTIFACT')
  const p: Package = JSON.parse(bytes.toString())
  requireThat(
    uuid(p.build) &&
      Array.isArray(p.client) &&
      p.client.length === 2 &&
      p.client.every((v) => typeof v === 'string') &&
      typeof p.server === 'string' &&
      digest(JSON.stringify([expected.template, p.source])) === expected.source &&
      digest(JSON.stringify(p.client)) === expected.client &&
      digest(p.server) === expected.server,
    503,
    'ARTIFACT',
  )
  return p
}
/** Canonicalize only documented inputs. Never accept project metadata in an action. */
export function decode(value: unknown): Action {
  requireThat(value && typeof value === 'object' && !Array.isArray(value))
  const v = value as Record<string, unknown>
  const count = Object.keys(value).length
  if (v.type === 'list' && count === 1) return { type: 'list' }
  if (v.type === 'toggle' && uuid(v.id) && count === 2) return { type: 'toggle', id: v.id }
  if (
    v.type === 'add' &&
    typeof v.title === 'string' &&
    v.title.trim() &&
    v.title.length <= 100 &&
    !v.title.includes('\0') &&
    count === 2
  )
    return { type: 'add', title: v.title.trim() }
  throw new Problem(400, 'INVALID')
}
/** Reject unexpected mutations returned by the fixed child before the database commit. */
export function verifyChange(before: Task[], a: Action, addedId: string, rows: unknown): Task[] {
  const next = structuredClone(before)
  if (a.type === 'add') next.push({ id: addedId, title: a.title, done: false })
  if (a.type === 'toggle') {
    const row = next.find((r) => r.id === a.id)
    requireThat(row, 409, 'CONFLICT')
    row.done = !row.done
  }
  deepStrictEqual(rows, next)
  return next
}
