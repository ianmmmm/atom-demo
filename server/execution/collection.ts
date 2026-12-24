import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { ensure, Fault, fields, record, strictJSON } from '../agent/guard.ts'
import type { Candidate } from './candidate.ts'
import type { Row } from './direct/execute.ts'

type Scalar = string | number | boolean
export type Values = Record<string, Scalar>
type Rule = { kind: 'add' | 'patch'; args: Values; expect: Values }
export type Contract = { defaults: Values; actions: Record<string, Rule> }
export type Command = { type: string; id?: string } & Record<string, unknown>
type Output = { rows: Row[]; value: unknown }
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
const validName = (key: string) =>
  /^[a-z][a-zA-Z0-9_]{0,31}$/.test(key) &&
  !['id', 'type', 'list', 'prototype'].includes(key) &&
  !Object.hasOwn(Object.prototype, key)
function values(raw: unknown, minimum = 0, maximum = 10): asserts raw is Values {
  ensure(
    record(raw) && Object.keys(raw).length >= minimum && Object.keys(raw).length <= maximum,
    'FIELDS',
  )
  for (const [name, v] of Object.entries(raw)) {
    ensure(validName(name), 'FIELD_NAME')
    ensure(
      typeof v === 'boolean' ||
        Number.isSafeInteger(v) ||
        (typeof v === 'string' && v.length <= 120 && !/[\p{Cc}\p{Cs}]/u.test(v)),
      'FIELD_VALUE',
    )
  }
}
function matches(raw: Values, shape: Values) {
  ensure(
    Object.entries(raw).every(([k, v]) => Object.hasOwn(shape, k) && typeof shape[k] === typeof v),
    'FIELD_TYPE',
  )
}

/** Parse a strict data-only declaration. Never import, transpile or evaluate a project's schema. */
export function contract(source: Candidate): Contract {
  const file = source.files.find((f) => f.path === 'shared/contract.ts')
  const literal = file?.source.trim().match(/^export\s+default\s+(\{[\s\S]*\})\s*;?$/)?.[1]
  ensure(literal && literal.length <= 6000, 'CONTRACT_JSON')
  return parseContract(strictJSON(literal))
}

/** Validate a server-supplied schema at the execution boundary. */
export function parseContract(raw: unknown): Contract {
  fields(raw, ['defaults', 'actions'])
  const { defaults, actions } = raw
  values(defaults, 1)
  ensure(record(actions) && Object.keys(actions).length <= 6, 'ACTIONS')
  const result: Contract = { defaults, actions: {} }
  let adds = 0
  for (const [name, rule] of Object.entries(actions)) {
    ensure(validName(name), 'ACTION_NAME')
    fields(rule, ['kind', 'args', 'expect'])
    const { kind, args, expect } = rule
    ensure(kind === 'add' || kind === 'patch', 'ACTION_KIND')
    values(args)
    values(expect, 1)
    matches(expect, defaults)
    if (kind === 'add') {
      adds++
      fields(expect, Object.keys(defaults))
    }
    result.actions[name] = { kind, args, expect }
  }
  ensure(adds === 1, 'ONE_ADD_REQUIRED')
  return result
}

/** Preserve field identity, including defaults used to project old records after a rollback. */
export function extend(registry: unknown, spec: Contract): Values {
  values(registry, 0, 32)
  for (const [k, v] of Object.entries(spec.defaults))
    ensure(!Object.hasOwn(registry, k) || registry[k] === v, 'INCOMPATIBLE_FIELD', 409)
  const next = { ...registry, ...spec.defaults }
  ensure(Object.keys(next).length <= 32, 'FIELD_LIMIT', 409)
  return next
}

/** Check an incremental edit against the selected code revision, not against trial records. */
export function compatible(before: Contract, after: Contract) {
  extend(before.defaults, after)
  matches(before.defaults, after.defaults)
  for (const [name, rule] of Object.entries(before.actions)) {
    const next = after.actions[name]
    ensure(next && rule.kind === next.kind, 'INCOMPATIBLE_ACTION')
    matches(rule.args, next.args)
    matches(rule.expect, next.expect)
  }
}

/** Restrict callers to the exact arguments declared for one operation on one row. */
export function command(spec: Contract, raw: unknown): Command {
  ensure(record(raw) && typeof raw.type === 'string', 'ACTION')
  const { type, ...rest } = raw
  if (type === 'list') {
    fields(rest, [])
    return { type }
  }
  ensure(Object.hasOwn(spec.actions, type), 'UNKNOWN_ACTION')
  const rule = spec.actions[type]!
  const args = { ...rest }
  if (rule.kind === 'patch') {
    ensure(validId(args.id), 'ROW_ID')
    delete args.id
  }
  fields(args, Object.keys(rule.args))
  values(args)
  matches(args, rule.args)
  return {
    type,
    ...(rule.kind === 'patch' ? { id: String(rest.id) } : {}),
    ...Object.fromEntries(Object.keys(rule.args).map((k) => [k, args[k]])),
  }
}

/** Project only visible fields. The original rows stay on the trusted host. */
export function projectRows(spec: Contract, rows: Row[]): Row[] {
  return rows.map((row) => {
    const data: Values = {}
    for (const [key, fallback] of Object.entries(spec.defaults))
      data[key] = Object.hasOwn(row, key) ? (row[key] as Scalar) : fallback
    values(data)
    matches(data, spec.defaults)
    ensure(validId(row.id), 'ROW_ID')
    return { id: row.id, ...data }
  })
}

/** Verify the returned view before merging. Reject extra rows, hidden fields and unrelated writes. */
export function validate(spec: Contract, before: Row[], action: Command, out: Output): Row[] {
  const after = out.rows
  ensure(
    after.length <= 50 &&
      Buffer.byteLength(JSON.stringify(after)) <= 56000 &&
      isDeepStrictEqual(after, out.value),
    'BAD_RESULT',
  )
  ensure(
    after.every((row) => record(row)) && isDeepStrictEqual(projectRows(spec, after), after),
    'BAD_SHAPE',
  )
  const expected = [...before]
  if (action.type !== 'list') {
    const rule = spec.actions[action.type]!
    if (rule.kind === 'add') {
      const row = after.at(-1)
      ensure(row && !before.some((r) => r.id === row.id), 'ROW_ID')
      expected.push(row)
    } else {
      const index = before.findIndex((r) => r.id === action.id)
      const row = after[index]
      ensure(index >= 0 && row, 'MISSING_ROW')
      expected[index] = {
        ...before[index]!,
        ...Object.fromEntries(Object.keys(rule.expect).map((k) => [k, row[k]])),
      }
    }
  }
  ensure(isDeepStrictEqual(expected, after), 'BAD_RESULT')
  return after
}

/** Merge verified visible fields by stable ID without dropping fields owned by later versions. */
export function mergeRows(original: Row[], verified: Row[]): Row[] {
  const byId = new Map(original.map((r) => [r.id, r]))
  const rows = verified.map((row) => ({ ...byId.get(row.id), ...row }))
  ensure(Buffer.byteLength(JSON.stringify(rows)) <= 56000, 'CAPACITY', 409)
  return rows
}

/** Run each patch against the same synthetic add result. No user records enter build tests. */
export async function exercise(
  spec: Contract,
  invoke: (rows: Row[], a: Command) => Promise<Output>,
) {
  const run = async (rows: Row[], action: Command) => {
    try {
      const before = structuredClone(rows)
      const output = await invoke(structuredClone(before), action)
      const result = validate(spec, before, action, output)
      if (action.type !== 'list') {
        const target = result.at(-1)!
        for (const [k, v] of Object.entries(spec.actions[action.type]!.expect))
          ensure(target[k] === v, 'EXAMPLE')
      }
      return result
    } catch (e) {
      if (
        e instanceof Fault &&
        /^(RUNTIME_(?!ACTION|IMPORT)|TIMEOUT|CANCELLED|HOST|LAUNCH_FAILED)/.test(e.code)
      )
        throw e
      throw new Fault('EXAMPLE_' + action.type, 422)
    }
  }
  const seed = await run([{ id: randomUUID(), ...spec.defaults }], { type: 'list' })
  const [name, add] = Object.entries(spec.actions).find(([, rule]) => rule.kind === 'add')!
  const created = await run(seed, { type: name, ...add.args })
  for (const [type, rule] of Object.entries(spec.actions))
    if (rule.kind === 'patch') await run(created, { type, id: created.at(-1)!.id, ...rule.args })
  await run(created, { type: 'list' })
}
