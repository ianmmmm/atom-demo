import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Pool, PoolClient } from 'pg'
import {
  authorize,
  recheck,
  PreviewError,
  type Grant,
  type Head,
  type Scope,
  type Ticket,
  type Mode,
} from '../../../server/execution/preview.ts'
import {
  release,
  unpack,
  decode,
  verifyChange,
  requireThat,
  type Task,
  type Action,
} from '../a3/protocol.ts'

type Project = Head & { items: Task[] }
type Session = Omit<Grant, 'expires'> & { items: Task[]; expires: Date }
type Pending = { ticket: Ticket; rows: Task[] }
export type Person = { project: string; actor: string }
/** Resolve both records under locks and always release them before starting a worker. */
async function lookup(c: PoolClient, scope: Scope) {
  const head = (
    await c.query<Project>('SELECT * FROM a4.projects WHERE project=$1 FOR UPDATE', [scope.project])
  ).rows[0]
  const row = (
    await c.query<Session>(
      'SELECT * FROM a4.sessions WHERE project=$1 AND id=$2 AND actor=$3 FOR UPDATE',
      [scope.project, scope.session, scope.actor],
    )
  ).rows[0]
  if (!head || !row) throw new PreviewError('DENIED')
  return { head, grant: { ...row, expires: row.expires.getTime() } }
}

/** Run only the digest-pinned task backend with an empty credential environment. */
async function execute(code: string, action: Action, items: Task[]) {
  const addedId = randomUUID()
  const worker = fileURLToPath(new URL('../a3/worker.js', import.meta.url))
  const child = fork(worker, [], {
    env: { NODE_ENV: 'production' },
    silent: true,
    execArgv: ['--permission', '--allow-fs-read=' + worker, '--max-old-space-size=48'],
  })
  return new Promise<Task[]>((resolve, reject) => {
    let result: unknown
    const timeout = setTimeout(() => child.kill('SIGKILL'), 6000)
    child.once('error', reject)
    child.once('message', (rows) => {
      result = rows
    })
    child.once('close', (status) => {
      clearTimeout(timeout)
      try {
        requireThat(status === 0, 503, 'WORKER_FAILED')
        resolve(verifyChange(items, action, addedId, result))
      } catch (e) {
        reject(e)
      }
    })
    child.send({ code, action, items, addedId }, (err) => {
      if (err) child.kill('SIGKILL')
    })
  })
}

/** A trusted fixed-batch harness. Inputs are local calls from the test service, never HTTP requests. */
export class Gateway {
  starts = 0
  private db: Pool
  private bytes: Buffer
  constructor(db: Pool, bytes: Buffer) {
    this.db = db
    this.bytes = bytes
  }
  private async tx<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.db.connect()
    let discard = false
    try {
      await c.query('BEGIN')
      await c.query('SET LOCAL ROLE a4_app')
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
  async create(owner: Person) {
    return this.tx(async (c) => {
      const result = await c.query(
        'INSERT INTO a4.projects(project,owner,version,release) VALUES($1,$2,3,$3) RETURNING current_user AS role',
        [owner.project, owner.actor, release],
      )
      return result.rows[0].role as string
    })
  }
  /** Issue a scoped preview only as owner. A second identity can only be invited to read. */
  async issue(owner: Person, actor: string, mode: Mode): Promise<Scope> {
    if (actor !== owner.actor && mode !== 'read') throw new PreviewError('DENIED')
    const session = randomUUID()
    return this.tx(async (c) => {
      const result = await c.query(
        `INSERT INTO a4.sessions(id,project,actor,mode,version,release,items)
 SELECT $1,project,$2,$3,version,release,CASE WHEN $3 IN ('history','trial') THEN items ELSE '[]'::jsonb END
 FROM a4.projects WHERE project=$4 AND owner=$5`,
        [session, actor, mode, owner.project, owner.actor],
      )
      if (result.rowCount !== 1) throw new PreviewError('DENIED')
      return { actor, project: owner.project, session }
    })
  }
  async close(owner: Person, scope: Scope) {
    return this.tx(async (c) => {
      const r = await c.query(
        'UPDATE a4.sessions s SET closed=true FROM a4.projects p WHERE s.project=p.project AND s.id=$1 AND p.project=$2 AND p.owner=$3',
        [scope.session, owner.project, owner.actor],
      )
      if (r.rowCount !== 1) throw new PreviewError('DENIED')
    })
  }
  async advance(owner: Person, version: number, revision: number) {
    return this.tx(async (c) => {
      const r = await c.query(
        'UPDATE a4.projects SET version=version+1 WHERE project=$1 AND owner=$2 AND version=$3 AND revision=$4 RETURNING version',
        [owner.project, owner.actor, version, revision],
      )
      if (r.rowCount !== 1) throw new PreviewError('CONFLICT')
      return r.rows[0].version as number
    })
  }
  /** Snapshot only authorized rows. A completion must pass a second check before delivery. */
  async prepare(scope: Scope, raw: unknown): Promise<Pending> {
    const action = decode(raw)
    const { ticket, items } = await this.tx(async (c) => {
      const { head, grant } = await lookup(c, scope)
      const ticket = authorize(scope, head, grant, action.type !== 'list', Date.now())
      return {
        ticket,
        items: grant.mode === 'trial' || grant.mode === 'history' ? grant.items : head.items,
      }
    })
    if (ticket.release !== release) throw new PreviewError('MISMATCH')
    const pkg = unpack(this.bytes)
    this.starts++
    const rows = await execute(pkg.server, action, items)
    return { ticket, rows }
  }
  /** Commit the trusted worker result to exactly one destination or reject it atomically. */
  async settle({ ticket, rows }: Pending) {
    return this.tx(async (c) => {
      const { head, grant } = await lookup(c, ticket)
      recheck(ticket, head, grant, Date.now())
      if (ticket.target !== 'read') {
        const result =
          ticket.target === 'project'
            ? await c.query(
                'UPDATE a4.projects SET items=$1, revision=revision+1 WHERE project=$2 AND revision=$3 AND version=$4 AND owner=$5 AND release=$6',
                [
                  JSON.stringify(rows),
                  ticket.project,
                  ticket.revision,
                  ticket.version,
                  ticket.actor,
                  ticket.release,
                ],
              )
            : await c.query(
                'UPDATE a4.sessions SET items=$1, revision=revision+1 WHERE id=$2 AND revision=$3 AND project=$4 AND actor=$5 AND NOT closed AND expires>clock_timestamp()',
                [
                  JSON.stringify(rows),
                  ticket.session,
                  ticket.revision,
                  ticket.project,
                  ticket.actor,
                ],
              )
        if (result.rowCount !== 1) throw new PreviewError('CONFLICT')
      }
      return {
        version: head.version,
        revision: ticket.revision + Number(ticket.target !== 'read'),
        rows,
      }
    })
  }
  async call(scope: Scope, action: Action = { type: 'list' }) {
    return this.settle(await this.prepare(scope, action))
  }
}
