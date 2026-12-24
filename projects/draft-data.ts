import { ensure } from '../server/agent/guard.ts'
import type { Row } from '../server/execution/direct/execute.ts'
import type { Sql } from './db.ts'

export type DraftData = { records: Row[]; revision: number; conflict: boolean }
type Stored = { records: Row[]; revision: number; baseline: Row[] }

/** Rebase draft edits onto current records by stable ID. Never resolve a conflicting field silently. */
export function rebaseDraft(saved: Stored, current: Row[]): DraftData {
  const { records, revision, baseline } = saved
  const blocked = { records, revision, conflict: true }
  const before = new Map(baseline.map((row) => [row.id, row]))
  const result = current.map((row) => ({ ...row }))
  const byId = new Map(result.map((row) => [row.id, row]))
  for (const row of records) {
    const original = before.get(row.id)
    const target = byId.get(row.id)
    if (!original) {
      if (target) return blocked
      result.push({ ...row })
      continue
    }
    if (!target) return blocked
    for (const [name, value] of Object.entries(row)) {
      if (value === original[name]) continue
      if (target[name] !== original[name] && target[name] !== value) return blocked
      target[name] = value
    }
  }
  if (result.length > 50 || Buffer.byteLength(JSON.stringify(result)) > 56000) return blocked
  return { records: result, revision, conflict: false }
}

/** The latest unadopted code shares one cloud working copy until the next adoption or restore. */
export async function readDraftData(
  c: Sql,
  project: string,
  head: number,
  current: Row[],
): Promise<DraftData> {
  const saved = (
    await c.query<Stored>(
      'SELECT records,revision,baseline FROM draft_data WHERE project=$1 AND head=$2',
      [project, head],
    )
  ).rows[0]
  return saved ? rebaseDraft(saved, current) : { records: current, revision: 0, conflict: false }
}

/** Persist a verified draft mutation inside the project transaction, independently of the live records. */
export async function writeDraftData(
  c: Sql,
  project: string,
  head: number,
  current: Row[],
  draft: DraftData,
  next: Row[],
): Promise<void> {
  ensure(!draft.conflict, 'DRAFT_CONFLICT', 409)
  ensure(draft.revision < 1000, 'CAPACITY', 429)
  if (!head && !draft.revision)
    await c.query(
      "INSERT INTO data(project,family) VALUES($1,'collection') ON CONFLICT DO NOTHING",
      [project],
    )
  const result = await c.query(
    `INSERT INTO draft_data(project,head,revision,baseline,records) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(project,head) DO UPDATE SET revision=excluded.revision,baseline=excluded.baseline,records=excluded.records
     WHERE draft_data.revision=excluded.revision-1 RETURNING revision`,
    [project, head, draft.revision + 1, JSON.stringify(current), JSON.stringify(next)],
  )
  ensure(result.rows.length, 'STALE_PREVIEW', 409)
}
