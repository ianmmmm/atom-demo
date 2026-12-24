import { resolve } from 'node:path'
import { fields, strictJSON, ensure, record, identifier } from '../../agent/guard.ts'
import { unpack, type Bundle } from './artifact.ts'
import { child } from './child.ts'

export type Row = Record<string, unknown> & { id: string }
/** Validate a proposed collection only. The trusted caller still verifies the business operation. */
export function result(raw: string) {
  const output = strictJSON(raw)
  fields(output, ['rows', 'value'])
  const { rows, value } = output
  ensure(Array.isArray(rows) && rows.length <= 100, 'ROW_LIMIT')
  const ids = new Set<string>()
  for (const row of rows) {
    ensure(record(row) && identifier(row.id) && !ids.has(row.id), 'INVALID_ROW')
    ids.add(row.id)
  }
  return { rows: rows as Row[], value }
}

/** One reviewed API invocation per process. Do not give this child any gateway credentials. */
export async function invoke(
  bundle: Bundle,
  approved: { inputHash: string; release: string },
  action: unknown,
  rows: readonly Row[],
  signal: AbortSignal,
) {
  const { api } = unpack(bundle, approved)
  const input = JSON.stringify({ api, action, rows })
  ensure(Buffer.byteLength(input) <= 256 * 1024, 'INPUT_LIMIT')
  const worker = resolve('server/execution/direct/worker.mjs')
  const raw = await child(
    '/usr/bin/unshare',
    [
      '--user',
      '--map-root-user',
      '--net',
      '--pid',
      '--fork',
      '--kill-child',
      '--',
      process.execPath,
      '--max-old-space-size=48',
      '--permission',
      '--allow-fs-read=' + worker,
      '--allow-fs-read=/proc/net/dev',
      worker,
    ],
    { input, cwd: '/tmp', timeout: 8000, maxBytes: 128 * 1024, signal, failure: 'RUNTIME' },
  )
  ensure(!signal.aborted, 'CANCELLED')
  return result(raw)
}
