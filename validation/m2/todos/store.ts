import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import {
  Problem,
  change,
  decode,
  modes,
  uuid,
  type Mode,
  type Snapshot,
} from './domain.ts'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
type Project = Snapshot & { id: string }
type Preview = { owner: string; project: string; mode: Mode; expires: number }
export type Opened = {
  project: string
  preview: string
  state: Snapshot
  mode: Mode
}
export type Receipt = { id: string; revision: number }
export const cookieName = '__Host-a0p'
export const newToken = () => randomBytes(32).toString('hex')
/** Keep ephemeral grants outside the iframe. A restart invalidates them, not the project. */
export class Gateway {
  private grants = new Map<string, Preview>()
  constructor(private db: Pool) {}
  /** Use a transaction-scoped role with no DDL or receipt update grants. */
  private async transaction<T>(
    work: (c: PoolClient) => Promise<T>,
  ): Promise<T> {
    const c = await this.db.connect()
    let discard = false
    try {
      await c.query('BEGIN')
      await c.query('SET LOCAL ROLE a0p_app')
      const value = await work(c)
      await c.query('COMMIT')
      return value
    } catch (e) {
      try {
        await c.query('ROLLBACK')
      } catch {
        discard = true
      }
      throw e
    } finally {
      c.release(discard)
    }
  }
  /** Resolve the project by the server-issued cookie. Never adopt a client-selected project. */
  async open(
    token: string,
    fresh: boolean,
    mode: Mode,
    expected?: string,
  ): Promise<Opened> {
    const owner = digest(token)
    if (!modes.includes(mode)) throw new Problem(400, 'INVALID')
    if (fresh && (expected !== undefined || mode !== 'current'))
      throw new Problem(403, 'DENIED')
    for (const [id, p] of this.grants)
      if (p.expires <= Date.now()) this.grants.delete(id)
    if (this.grants.size >= 2000) throw new Problem(429, 'BUSY')
    const row = await this.transaction(async (c) => {
      if (fresh)
        await c.query('INSERT INTO a0p.projects(id,owner_hash) VALUES($1,$2)', [
          randomUUID(),
          owner,
        ])
      const r = await c.query<Project>(
        'SELECT id,revision,items FROM a0p.projects WHERE owner_hash=$1 AND NOT revoked AND valid_until>now()',
        [owner],
      )
      const p = r.rows[0]
      if (!p || (expected !== undefined && expected !== p.id))
        throw new Problem(403, 'DENIED')
      return p
    })
    const preview = randomUUID()
    this.grants.set(preview, {
      owner,
      mode,
      project: row.id,
      expires: Date.now() + 1800000,
    })
    return {
      project: row.id,
      preview,
      mode,
      state: { revision: row.revision, items: row.items },
    }
  }
  close(token: string, preview: string): void {
    if (this.grants.get(preview)?.owner === digest(token))
      this.grants.delete(preview)
  }
  /** Lock and recheck ownership before reading receipts, applying the operation and committing once. */
  async write(
    token: string,
    preview: string,
    project: string,
    input: unknown,
  ): Promise<Receipt> {
    const p = this.grants.get(preview)
    if (!p || p.expires <= Date.now()) throw new Problem(410, 'EXPIRED')
    if (
      !uuid(project) ||
      p.owner !== digest(token) ||
      p.project !== project ||
      p.mode !== 'current'
    )
      throw new Problem(403, 'DENIED')
    const w = decode(input),
      fingerprint = digest(JSON.stringify(w))
    return this.transaction(async (c) => {
      const result = await c.query<Snapshot>(
        'SELECT revision,items FROM a0p.projects WHERE id=$1 AND owner_hash=$2 AND NOT revoked AND valid_until>now() FOR UPDATE',
        [project, p.owner],
      )
      const s = result.rows[0]
      if (!s || this.grants.get(preview) !== p || p.expires <= Date.now())
        throw new Problem(403, 'DENIED')
      const prior = (
        await c.query<{ fingerprint: string; revision: number }>(
          'SELECT fingerprint,revision FROM a0p.receipts WHERE project=$1 AND op=$2',
          [project, w.id],
        )
      ).rows[0]
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Problem(409, 'REUSED')
        return { id: w.id, revision: prior.revision }
      }
      if (s.revision >= 2000) throw new Problem(422, 'LIMIT')
      const next = change(s, w)
      const updated = await c.query(
        'UPDATE a0p.projects SET items=$1,revision=$2 WHERE id=$3 AND revision=$4',
        [JSON.stringify(next.items), next.revision, project, s.revision],
      )
      if (updated.rowCount !== 1) throw new Problem(409, 'CONFLICT')
      await c.query(
        'INSERT INTO a0p.receipts(project,op,fingerprint,revision) VALUES($1,$2,$3,$4)',
        [project, w.id, fingerprint, next.revision],
      )
      return { id: w.id, revision: next.revision }
    })
  }
}
