import { randomUUID } from 'node:crypto'
import { ensure, Fault, fields, record } from '../server/agent/guard.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import type { Row } from '../server/execution/direct/execute.ts'
import {
  command,
  exercise,
  parseContract,
  projectRows,
  type Contract,
} from '../server/execution/collection.ts'
import { runWorker } from './isolated.ts'

export const managedApi = 'atom:collection-v1'

/** A literal selects a data protocol. It never grants permission to load any project module. */
export function managed(source: Candidate): boolean {
  const entry = source.files.find((f) => f.path === 'server/api.ts')?.source.trim()
  return !!entry && /^export\s+default\s+(["'])atom:collection-v1\1\s*;?$/.test(entry)
}

/** Only direct assignment of declared fields is supported. Business logic stays on the review path. */
export function verifyManaged(spec: Contract): void {
  for (const rule of Object.values(spec.actions)) {
    const keys = Object.keys(rule.args)
    ensure(
      keys.every(
        (k) => Object.hasOwn(spec.defaults, k) && typeof rule.args[k] === typeof spec.defaults[k],
      ),
      'MANAGED_FIELDS',
    )
    if (rule.kind === 'patch')
      ensure(
        keys.length === Object.keys(rule.expect).length &&
          keys.every((k) => Object.hasOwn(rule.expect, k)),
        'MANAGED_FIELDS',
      )
  }
}

/** Interpret a checked operation on a detached copy. No source, database connection or ambient credentials are needed. */
function apply(spec: Contract, input: Row[], raw: unknown) {
  const rows = projectRows(spec, input)
  const { type, id, ...args } = command(spec, raw)
  if (type !== 'list') {
    const rule = spec.actions[type]!
    if (rule.kind === 'add') {
      ensure(rows.length < 50, 'CAPACITY')
      rows.push({ id: randomUUID(), ...spec.defaults, ...args })
    } else {
      const index = rows.findIndex((r) => r.id === id)
      ensure(index >= 0, 'MISSING_ROW')
      rows[index] = { ...rows[index]!, ...args }
    }
  }
  return { rows, value: rows }
}

/** The child accepts only a validated data contract plus either synthetic examples or one action. */
async function processData(input: unknown) {
  ensure(record(input), 'REQUEST')
  const check = input.check === true
  fields(input, check ? ['spec', 'check'] : ['spec', 'rows', 'action'])
  const spec = parseContract(input.spec)
  verifyManaged(spec)
  if (check) {
    await exercise(spec, async (rows, action) => apply(spec, rows, action))
    return { ok: true }
  }
  ensure(Array.isArray(input.rows) && input.rows.length <= 50, 'CAPACITY')
  return apply(spec, input.rows, input.action)
}

if (process.argv[2] === '--collection' && process.send) {
  process.once('message', (input: unknown) => {
    void processData(input)
      .catch((error: unknown) => ({
        error: error instanceof Fault ? error.code : 'RUNNER',
      }))
      .then((reply) => process.send!(reply, (error: Error | null) => process.exit(error ? 1 : 0)))
  })
}

/** Test the declared operations on synthetic rows before any artifact is saved. */
export async function checkManaged(spec: Contract, signal: AbortSignal): Promise<void> {
  const reply = await runWorker('collection', { spec, check: true }, signal)
  ensure(record(reply), 'RUNNER')
  if (typeof reply.error === 'string' && /^EXAMPLE_[a-zA-Z0-9_]+$/.test(reply.error))
    throw new Fault(reply.error)
  ensure(reply.ok === true, 'RUNNER')
}

/** Execute the fixed Node handler only. Versions revalidates returned rows before committing. */
export async function executeManaged(spec: Contract, rows: Row[], action: unknown) {
  const reply = await runWorker('collection', { spec, rows, action }, AbortSignal.timeout(10000))
  ensure(record(reply) && Array.isArray(reply.rows), 'RUNNER', 502)
  return { rows: reply.rows as Row[], value: reply.value }
}
