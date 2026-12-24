import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { deepStrictEqual } from 'node:assert'
import { Pool, type PoolClient } from 'pg'
import {
  digest,
  manifest,
  release,
  unpack,
  verifyChange,
  requireThat,
  Problem,
  uuid,
  type Task,
  type Action,
} from './protocol.ts'

type Project = { id: string; revision: number; items: Task[] }
type Artifact = { package: Buffer; manifest: unknown; build: string; created: Date }
export const boot = randomUUID()
/** Only the migration path can insert missing releases. Never overwrite an existing artifact. */
export async function migrate(db: Pool): Promise<void> {
  requireThat(process.version === manifest.node, 503, 'NODE_VERSION')
  await db.query(await readFile('schema.sql', 'utf8'))
  if (!(await db.query('SELECT 1 FROM a3.releases WHERE id=$1', [release])).rowCount) {
    const bytes = await readFile('release.json')
    const p = unpack(bytes)
    await db.query(
      'INSERT INTO a3.releases(id,manifest,package,build) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [release, manifest, bytes, p.build],
    )
    console.info('Imported verified sample')
  }
}
/** Run one short-lived, trusted API process. Wait for exit before accepting its response. */
async function run(code: string, action: Action, items: Task[]) {
  const addedId = randomUUID()
  const child = fork(new URL('./worker.js', import.meta.url), [], {
    env: { NODE_ENV: 'production' },
    execArgv: ['--max-old-space-size=48'],
    silent: true,
  })
  let output: unknown
  const instance = randomUUID()
  const rows = await new Promise<Task[]>((resolve, reject) => {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 4500)
    child.once('error', reject)
    child.once('message', (data) => {
      output = data
    })
    child.once('close', (status) => {
      clearTimeout(timeout)
      try {
        requireThat(status === 0, 503, 'RUNTIME')
        resolve(verifyChange(items, action, addedId, output))
      } catch (e) {
        reject(e)
      }
    })
    child.send({ code, action, items, addedId }, (err) => {
      if (err) child.kill('SIGKILL')
    })
  })
  return { rows, instance }
}
/** Every gateway operation switches to the restricted role before reading data. */
export async function transaction<T>(db: Pool, work: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect()
  let discard = false
  try {
    await c.query('BEGIN')
    await c.query('SET LOCAL ROLE a3_app')
    const result = await work(c)
    await c.query('COMMIT')
    return result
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
/** Resolve bytes through the authenticated project reference, never through client input. */
async function readPackage(c: PoolClient, id: string, owner: string) {
  const row = (
    await c.query<Artifact>(
      'SELECT r.manifest,r.package,r.build,r.created FROM a3.releases r JOIN a3.projects p ON p.release=r.id WHERE p.id=$1 AND p.owner_hash=$2 AND r.id=$3 AND p.valid_until>now()',
      [id, owner, release],
    )
  ).rows[0]
  requireThat(row, 503, 'ARTIFACT')
  deepStrictEqual(row.manifest, manifest)
  const data = unpack(row.package)
  requireThat(row.build === data.build, 503, 'ARTIFACT')
  return { ...data, created: row.created, bytes: row.package.length }
}
export type Command = {
  project: string
  release: string
  action: Action
  revision: number
  operation: string
}
/** Authorize a read or serialize a single write and receipt in the same transaction. */
export async function access(db: Pool, owner: string, fresh: boolean, cmd?: Command) {
  return transaction(db, async (c) => {
    if (fresh) {
      requireThat(!cmd, 403, 'DENIED')
      await c.query('SELECT pg_advisory_xact_lock(281104)')
      requireThat(
        Number((await c.query('SELECT count(*) AS n FROM a3.projects')).rows[0].n) < 200,
        429,
        'CAPACITY',
      )
      await c.query('INSERT INTO a3.projects(id,owner_hash,release) VALUES($1,$2,$3)', [
        randomUUID(),
        owner,
        release,
      ])
    }
    const p = (
      await c.query<Project>(
        'SELECT id,revision,items FROM a3.projects WHERE owner_hash=$1 AND release=$2 AND valid_until>now() FOR UPDATE',
        [owner, release],
      )
    ).rows[0]
    requireThat(p && (!cmd || (cmd.project === p.id && cmd.release === release)), 403, 'DENIED')
    const pkg = await readPackage(c, p.id, owner)
    let replay = false
    const write = cmd && cmd.action.type !== 'list'
    const fingerprint = digest(JSON.stringify([release, cmd?.revision, cmd?.action]))
    if (write) {
      requireThat(uuid(cmd.operation) && Number.isSafeInteger(cmd.revision))
      const old = (
        await c.query<{ fingerprint: string }>(
          'SELECT fingerprint FROM a3.receipts WHERE project=$1 AND operation=$2',
          [p.id, cmd.operation],
        )
      ).rows[0]
      if (old) {
        requireThat(old.fingerprint === fingerprint, 409, 'REUSED')
        replay = true
      } else {
        requireThat(cmd.revision === p.revision, 409, 'CONFLICT')
        requireThat(
          p.revision < 200 && (cmd.action.type !== 'add' || p.items.length < 40),
          422,
          'LIMIT',
        )
        const a = cmd.action
        if (a.type === 'toggle')
          requireThat(
            p.items.some((t) => t.id === a.id),
            409,
            'CONFLICT',
          )
      }
    }
    const { rows, instance } = await run(
      pkg.server,
      cmd && !replay ? cmd.action : { type: 'list' },
      p.items,
    )
    if (write && !replay) {
      const updated = await c.query(
        'UPDATE a3.projects SET items=$1, revision=revision+1 WHERE id=$2 AND owner_hash=$3 AND revision=$4 AND release=$5 AND valid_until>now()',
        [JSON.stringify(rows), p.id, owner, p.revision, release],
      )
      requireThat(updated.rowCount === 1, 409, 'CONFLICT')
      p.revision++
      await c.query(
        'INSERT INTO a3.receipts(project,operation,fingerprint,revision) VALUES($1,$2,$3,$4)',
        [p.id, cmd.operation, fingerprint, p.revision],
      )
    }
    return {
      project: p.id,
      release,
      revision: p.revision,
      rows,
      instance,
      boot,
      build: pkg.build,
      created: pkg.created,
      bytes: pkg.bytes,
      operation: cmd?.operation,
      replay,
      ...(!cmd
        ? { client: pkg.client, clientHash: manifest.client, serverHash: manifest.server }
        : {}),
    }
  })
}
