import { randomBytes, randomUUID } from 'node:crypto'
import { digest, ensure, identifier, sensitive } from '../server/agent/guard.ts'
import type { Input } from '../server/agent/context.ts'
import type { Run, Task } from '../server/agent/runtime.ts'
import type { ProjectBase } from '../server/agent/project-tools.ts'
import type { Database, Sql } from './db.ts'
import { persistBundle } from './dynamic.ts'
import type { Bundle } from '../server/execution/direct/artifact.ts'
import { loadSnapshot, saveSnapshot, type Baseline } from './snapshots.ts'
import { parseSubmission, uuid } from './submission.ts'

type Project = { id: string; revision: number; latest: string | null; seq: number }
type Status =
  | 'running'
  | 'waiting'
  | 'answered'
  | 'saved'
  | 'interrupted'
  | 'cancelled'
  | 'failed'
  | 'unsupported'
  | 'stopped'
type Row = Baseline & {
  task: string
  state: Status
  used: number
  fingerprint: string
  request: string
}
type Prepare = (task: Task, input: Input, base?: ProjectBase) => Run
const receipt = (r: Row) => ({
  projectId: r.project,
  runId: r.id,
  taskId: r.task,
  state: r.state,
  requestId: r.request,
})
const active = (r: Row) => r.state === 'running' || r.state === 'waiting'

/** Append under the project lock. A rollback also undoes the sequence allocation. */
async function append(c: Sql, r: Row, payload: object) {
  await c.query(
    `WITH next AS (UPDATE b1.projects SET seq=seq+1,updated=clock_timestamp()
    WHERE id=$1 RETURNING seq)
    INSERT INTO b1.events(project,seq,id,run,task,payload) SELECT $1,seq,$2,$3,$4,$5 FROM next`,
    [r.project, randomUUID(), r.id, r.task, JSON.stringify(payload)],
  )
}

async function terminate(c: Sql, r: Row, state: 'cancelled' | 'interrupted') {
  await c.query('UPDATE b1.runs SET state=$2 WHERE id=$1', [r.id, state])
  await append(c, r, { kind: 'result', state })
  r.state = state
}

/** Recover abandoned leases on access. No provider request is ever resumed automatically. */
export async function lockProject(c: Sql, owner: string, id: string) {
  const p = (
    await c.query<Project>(
      'SELECT id,latest,revision,seq FROM b1.projects WHERE id=$1 AND owner=$2 FOR UPDATE',
      [id, owner],
    )
  ).rows[0]
  ensure(p, 'NOT_FOUND', 404)
  const current = (
    await c.query<Row & { expired: boolean }>(
      `SELECT *,deadline<=clock_timestamp() AS expired FROM b1.runs
    WHERE project=$1 AND state IN ('running','waiting') FOR UPDATE`,
      [id],
    )
  ).rows[0]
  if (current?.expired) {
    await terminate(c, current, 'interrupted')
    p.seq++
  }
  return { p, current: current && active(current) ? current : undefined }
}

async function byRequest(c: Sql, owner: string, request: string) {
  return (
    await c.query<Row>('SELECT * FROM b1.runs WHERE owner=$1 AND request=$2', [owner, request])
  ).rows[0]
}
async function findRun(c: Sql, owner: string, id: string) {
  const r = (await c.query<Row>('SELECT * FROM b1.runs WHERE owner=$1 AND id=$2', [owner, id]))
    .rows[0]
  ensure(r, 'NOT_FOUND', 404)
  return r
}

/** All service instances acquire locks in owner, project, run order. No model I/O inside SQL. */
export class ProjectStore {
  constructor(private readonly db: Database) {}

  /** Issue a random browser credential. Store only the digest, never accept a client-selected new ID. */
  async session(old?: string) {
    return this.db.transaction(async (c) => {
      if (old) {
        const found = await c.query(
          'SELECT id FROM b1.owners WHERE id=$1 AND expires>clock_timestamp()',
          [digest(old)],
        )
        if (found.rows.length) return old
      }
      const token = randomBytes(32).toString('hex')
      await c.query(
        "INSERT INTO b1.owners(id,expires) VALUES($1,clock_timestamp()+interval '30 days')",
        [digest(token)],
      )
      return token
    })
  }

  transaction<T>(owner: string, work: (c: Sql) => Promise<T>): Promise<T> {
    return this.db.transaction(async (c) => {
      const auth = await c.query(
        'SELECT id FROM b1.owners WHERE id=$1 AND expires>clock_timestamp() FOR UPDATE',
        [owner],
      )
      ensure(auth.rows.length, 'SESSION', 401)
      return work(c)
    })
  }

  /** Register a new request or return its original receipt before considering the current revision. */
  async accept(owner: string, body: unknown, prepare: Prepare, reviewed = false) {
    const cmd = parseSubmission(body)
    return this.transaction(owner, async (c) => {
      const previous = await byRequest(c, owner, cmd.requestId)
      if (previous) {
        ensure(previous.fingerprint === cmd.fingerprint, 'REQUEST_CONFLICT', 409)
        await lockProject(c, owner, previous.project)
        return { receipt: receipt(await findRun(c, owner, previous.id)), run: undefined }
      }
      const id = cmd.projectId ?? randomUUID()
      if (!cmd.projectId) {
        const created = await c.query(
          `INSERT INTO b1.projects(id,owner) SELECT $1,$2
          WHERE (SELECT count(*) FROM b1.projects WHERE owner=$2)<32 RETURNING id`,
          [id, owner],
        )
        ensure(created.rows.length, 'PROJECT_LIMIT', 429)
      }
      const { p, current } = await lockProject(c, owner, id)
      ensure(p.revision === cmd.revision && p.latest === cmd.baseId, 'STALE_BASE', 409)
      const limits = (
        await c.query<{ recent: number; total: number }>(
          `SELECT count(*) FILTER(WHERE created>clock_timestamp()-interval '1 minute')::int AS recent,
         count(*) FILTER(WHERE project=$2)::int AS total FROM b1.runs WHERE owner=$1`,
          [owner, id],
        )
      ).rows[0]!
      ensure(limits.recent < 12 && limits.total < 128 && p.revision < 64, 'CAPACITY', 429)
      const { action } = cmd
      let taskId: string = randomUUID(),
        used = 0,
        retryOf: string | undefined
      let input: Input
      if ('replyTo' in action) {
        ensure(
          current?.id === action.replyTo &&
            current.state === 'waiting' &&
            current.question &&
            !current.reply &&
            current.used < 8,
          'REPLY',
          409,
        )
        input = {
          goal: current.goal,
          clarification: { question: current.question, answer: action.answer },
        }
        taskId = current.task
        used = current.used
        const claimed = await c.query(
          "UPDATE b1.runs SET state='answered' WHERE id=$1 AND deadline>clock_timestamp() RETURNING id",
          [current.id],
        )
        ensure(claimed.rows.length, 'REPLY', 409)
      } else {
        ensure(!current, 'BUSY', 409)
        if ('retryOf' in action) {
          const old = await findRun(c, owner, action.retryOf)
          ensure(
            old.project === id &&
              old.revision === p.revision &&
              old.base === p.latest &&
              ['failed', 'cancelled', 'interrupted', 'stopped'].includes(old.state),
            'RETRY',
            409,
          )
          input = {
            goal: old.goal,
            clarification:
              old.reply && old.question ? { question: old.question, answer: old.reply } : undefined,
          }
          retryOf = old.task
        } else input = { goal: action.goal }
      }
      const base = p.latest ? await loadSnapshot(c, id, p.latest) : undefined
      ensure((base?.materials.length ?? 0) + (input.clarification ? 2 : 1) <= 128, 'CAPACITY', 429)
      const run = prepare({ id: taskId, used, goalHash: digest(input.goal), retryOf }, input, base)
      const r = (
        await c.query<Row>(
          `INSERT INTO b1.runs
        (id,owner,project,task,request,fingerprint,revision,base,retry_of,goal,question,reply,used,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'running') RETURNING *`,
          [
            run.id,
            owner,
            id,
            taskId,
            cmd.requestId,
            cmd.fingerprint,
            p.revision,
            p.latest,
            retryOf ?? null,
            input.goal,
            input.clarification?.question ?? null,
            input.clarification?.answer ?? null,
            used,
          ],
        )
      ).rows[0]!
      if (reviewed)
        await c.query(
          "UPDATE b1.runs SET deadline=clock_timestamp()+interval '15 minutes' WHERE id=$1",
          [run.id],
        )
      await append(
        c,
        r,
        'retryOf' in action
          ? { kind: 'retry', retryOf: action.retryOf }
          : {
              kind: 'user',
              text: 'goal' in action ? action.goal : action.answer,
              baseId: p.latest,
            },
      )
      return { receipt: receipt(r), run }
    })
  }

  /** Fetch field metadata only for an active run. Business records never enter agent context. */
  async registry(owner: string, id: string) {
    return this.transaction(owner, async (c) => {
      const row = await findRun(c, owner, id)
      const { current } = await lockProject(c, owner, row.project)
      ensure(current?.id === id && current.state === 'running', 'REVOKED')
      return (
        (await c.query('SELECT registry FROM b33.data WHERE project=$1', [row.project])).rows[0]
          ?.registry ?? {}
      )
    })
  }
  /** Check ownership and active lease again before each paid provider turn. */
  async permitted(owner: string, id: string) {
    return this.transaction(owner, async (c) => {
      const row = await findRun(c, owner, id)
      const { current } = await lockProject(c, owner, row.project)
      return current?.id === id && current.state === 'running'
    })
  }

  /** Atomically persist only a completed internal Run. A cancelled or superseded run has no write authority. */
  async complete(
    owner: string,
    run: Run,
    origin?: 'sample' | 'cloud',
    reviewed?: { bundle: Bundle | undefined },
  ) {
    const status = run.status()
    ensure(run.ended && 'reason' in status, 'NOT_ENDED')
    return this.transaction(owner, async (c) => {
      const row = await findRun(c, owner, run.id)
      const { p, current } = await lockProject(c, owner, row.project)
      if (!current || current.id !== run.id || current.state !== 'running')
        return receipt(await findRun(c, owner, row.id))
      ensure(
        current.task === run.task.id &&
          current.base === p.latest &&
          current.revision === p.revision,
        'STALE_BASE',
        409,
      )
      const answer = run.answer
      let state: Status = 'failed'
      let snapshot
      if (status.reason === 'draft_requested') {
        ensure(run.projectDraft, 'MISSING_RESULT')
        snapshot = await saveSnapshot(c, current, run.projectDraft)
        if (reviewed)
          await persistBundle(c, row.project, run.projectDraft.candidate.inputHash, reviewed.bundle)
        state = 'saved'
      } else if (answer) {
        ensure(!sensitive(answer.message), 'CREDENTIAL')
        state = answer.outcome === 'clarify' ? 'waiting' : 'unsupported'
        if (state === 'waiting') ensure(!current.reply && run.task.used < 8, 'REPLY', 409)
      } else if (status.reason === 'cancelled' || status.reason === 'stopped') state = status.reason
      const update = await c.query(
        `UPDATE b1.runs SET state=$2,used=$3,
        question=coalesce($4,question),deadline=CASE WHEN $2='waiting' THEN clock_timestamp()+interval '10 minutes' ELSE deadline END
        WHERE id=$1 AND state='running' AND deadline>clock_timestamp()
        AND EXISTS (SELECT 1 FROM b1.owners WHERE id=$5 AND expires>clock_timestamp()) RETURNING id`,
        [run.id, state, run.task.used, state === 'waiting' ? answer!.message : null, owner],
      )
      ensure(update.rows.length, 'LEASE_EXPIRED', 409)
      const tools = status.events.filter((e) => e.tool).map((e) => ({ turn: e.turn, tool: e.tool }))
      await append(c, current, {
        kind: 'result',
        origin: status.turns ? origin : 'platform',
        elapsedMs: status.events.at(-1)?.elapsedMs,
        corrections: status.events
          .filter((e) => e.correction)
          .map((e) => ({ turn: e.turn, issue: e.issue })),
        state,
        turns: status.turns,
        ...(reviewed && snapshot ? { built: true } : {}),
        tools,
        snapshot,
        message: answer?.message,
        reason: answer?.reason ?? status.detail ?? status.reason,
      })
      return receipt({ ...current, state })
    })
  }

  /** Read a durable receipt even if later requests have moved the draft pointer. */
  async lookup(owner: string, request: string) {
    ensure(identifier(request))
    return this.transaction(owner, async (c) => {
      const row = await byRequest(c, owner, request)
      ensure(row, 'NOT_FOUND', 404)
      await lockProject(c, owner, row.project)
      return receipt(await findRun(c, owner, row.id))
    })
  }

  /** Conditional cancellation also handles a lost COMMIT acknowledgment without undoing a saved draft. */
  async stop(owner: string, id: string, state: 'cancelled' | 'interrupted' = 'cancelled') {
    uuid(id)
    return this.transaction(owner, async (c) => {
      const row = await findRun(c, owner, id)
      const { current } = await lockProject(c, owner, row.project)
      if (current?.id === id && (state === 'cancelled' || current.state === 'running'))
        await terminate(c, current, state)
      return receipt(await findRun(c, owner, id))
    })
  }

  /** List only authorized projects, without sources or model data. */
  async list(owner: string) {
    return this.transaction(
      owner,
      async (c) =>
        (
          await c.query<Project>(
            `SELECT id,revision,latest,seq,updated,
            (SELECT left(goal,72) FROM b1.runs WHERE project=p.id ORDER BY created LIMIT 1) AS title
           FROM b1.projects p WHERE owner=$1 ORDER BY updated DESC,id`,
            [owner],
          )
        ).rows,
    )
  }

  /** Read a bounded page of events. The cursor is the last returned sequence, not the project head. */
  async timeline(owner: string, id: string, after: number) {
    uuid(id)
    ensure(Number.isSafeInteger(after) && after >= 0 && after <= 2147483647, 'CURSOR')
    return this.transaction(owner, async (c) => {
      const { p, current } = await lockProject(c, owner, id)
      const events = (
        await c.query<{ seq: number; payload: object }>(
          `SELECT seq,id,task,run,created,payload FROM b1.events
        WHERE project=$1 AND seq>$2 ORDER BY seq LIMIT 50`,
          [id, after],
        )
      ).rows
      return {
        project: p,
        active: current ? receipt(current) : null,
        events,
        cursor: events.at(-1)?.seq ?? after,
      }
    })
  }

  /** Retrieve immutable source files by project-scoped snapshot ID. */
  async snapshot(owner: string, id: string, snapshotId: string) {
    uuid(id)
    uuid(snapshotId)
    return this.transaction(owner, async (c) => {
      await lockProject(c, owner, id)
      return loadSnapshot(c, id, snapshotId)
    })
  }
}
