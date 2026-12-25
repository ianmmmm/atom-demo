import { randomUUID } from 'node:crypto'
import { requirementSnapshot, type Material } from '../server/agent/context.ts'
import { digest, ensure, sensitive } from '../server/agent/guard.ts'
import { assertProfile, type Profile } from '../server/agent/profiles.ts'
import type { ProjectResult } from '../server/agent/project-tools.ts'
import type { Sql } from './db.ts'
import { readLock, type NpmLock } from './npm-lock.ts'

type Stored = {
  id: string
  revision: number
  parent: string | null
  profile: Profile
  hash: string
  manifest: { path: string; hash: string }[]
  materials: Material[]
  evidence: ProjectResult['evidence'] & { npmLock?: NpmLock }
  changes: ProjectResult['changes']
}

/** Only called after locking the authorized project. Restore exact text in manifest order. */
export async function loadSnapshot(c: Sql, project: string, id: string) {
  const row = (
    await c.query<Stored>('SELECT * FROM b1.snapshots WHERE project=$1 AND id=$2', [project, id])
  ).rows[0]
  ensure(row, 'NOT_FOUND', 404)
  assertProfile(row.profile)
  const npmLock = readLock(row.hash, row.evidence.npmLock)
  const blobs = await c.query<{ hash: string; source: string }>(
    'SELECT hash,source FROM b1.blobs WHERE project=$1 AND hash=ANY($2::text[])',
    [project, row.manifest.map((f) => f.hash)],
  )
  const byHash = new Map(blobs.rows.map((b) => [b.hash, b.source]))
  const files = row.manifest.map(({ path, hash }) => {
    const source = byHash.get(hash)
    ensure(source && digest(source) === hash, 'CORRUPT_SNAPSHOT', 503)
    return { path, source }
  })
  ensure(
    row.evidence.ok && row.evidence.inputHash === row.hash && row.profile === row.evidence.template,
    'CORRUPT_SNAPSHOT',
    503,
  )
  return {
    id: row.id,
    revision: row.revision,
    parent: row.parent,
    profile: row.profile,
    candidate: { inputHash: row.hash, files },
    materials: requirementSnapshot(row.materials),
    evidence: { ...row.evidence, npmLock },
    changes: row.changes,
  } as const
}

export interface Baseline {
  project: string
  id: string
  revision: number
  base: string | null
  goal: string
  question: string | null
  reply: string | null
}

/** Bind the immutable Run result to the locked base and store new file bytes once per project. */
export async function saveSnapshot(c: Sql, r: Baseline, s: ProjectResult, npmLock?: NpmLock) {
  const previous = r.base ? await loadSnapshot(c, r.project, r.base) : undefined
  const { profile, candidate, evidence, baseHash } = s
  ensure(
    (previous?.candidate.inputHash ?? null) === baseHash &&
      (!previous || (previous.profile === profile && previous.revision === r.revision)) &&
      evidence.policy === 'project-static-v1' &&
      evidence.ok &&
      evidence.runId === r.id &&
      evidence.template === profile &&
      evidence.inputHash === candidate.inputHash &&
      candidate.inputHash !== baseHash,
    'SNAPSHOT_CONFLICT',
    409,
  )
  const materials: Material[] = [...(previous?.materials ?? [])]
  const add = (id: string, text: string) =>
    materials.push({ kind: 'requirement', id, order: materials.length, text })
  add(r.id, r.goal)
  if (r.reply && r.question) add(r.id + '-answer', r.question + '\n' + r.reply)
  requirementSnapshot(materials)
  const manifest = candidate.files.map((f) => ({ path: f.path, hash: digest(f.source) }))
  const sources = candidate.files.map((f) => f.source)
  ensure(!sources.some(sensitive), 'CREDENTIAL')
  await c.query(
    `INSERT INTO b1.blobs(project,hash,source)
    SELECT $1,hash,source FROM unnest($2::text[],$3::text[]) AS rows(hash,source)
    ON CONFLICT(project,hash) DO NOTHING`,
    [r.project, manifest.map((f) => f.hash), sources],
  )
  const id = randomUUID()
  await c.query(
    `INSERT INTO b1.snapshots(project,id,run,revision,parent,profile,hash,manifest,materials,evidence,changes)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      r.project,
      id,
      r.id,
      r.revision + 1,
      r.base,
      profile,
      candidate.inputHash,
      JSON.stringify(manifest),
      JSON.stringify(materials),
      JSON.stringify({ ...evidence, npmLock }),
      JSON.stringify(s.changes),
    ],
  )
  const updated = await c.query(
    `UPDATE b1.projects SET latest=$1,revision=revision+1
    WHERE id=$2 AND revision=$3 AND latest IS NOT DISTINCT FROM $4 RETURNING revision`,
    [id, r.project, r.revision, r.base],
  )
  ensure(updated.rows.length, 'SNAPSHOT_CONFLICT', 409)
  return {
    id,
    revision: r.revision + 1,
    profile,
    bytes: candidate.files.reduce((sum, file) => sum + Buffer.byteLength(file.source), 0),
    changes: s.changes.map(({ path, kind }) => ({ path, kind })),
  }
}
