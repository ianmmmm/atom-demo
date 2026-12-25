import { randomBytes, randomUUID } from 'node:crypto'
import { digest, ensure, identifier, sensitive } from '../server/agent/guard.ts'
import type { Attempt, Input } from '../server/agent/context.ts'
import type { Run, Task } from '../server/agent/runtime.ts'
import type { ProjectBase } from '../server/agent/project-tools.ts'
import type { Database, Sql } from './db.ts'
import { managed, managedApi } from './managed.ts'
import { persistBundle } from './dynamic.ts'
import { readLock, type NpmLock } from './npm-lock.ts'
import type { Bundle } from '../server/execution/direct/artifact.ts'
import { loadSnapshot, saveSnapshot, type Baseline } from './snapshots.ts'
import { fullStack, type Profile } from '../server/agent/profiles.ts'
import { parseSubmission, uuid, type Target } from './submission.ts'

// Keep the original user preference immutable. Only a committed snapshot pins an automatic project.
const resolvedTarget = `(SELECT CASE WHEN t.target='auto' AND s.profile IS NOT NULL
    THEN CASE WHEN s.profile='${fullStack}' THEN 'fullstack' ELSE 'browser' END
    ELSE t.target END FROM targets t LEFT JOIN b1.snapshots s
    ON s.project=t.project AND s.id=p.latest WHERE t.project=p.id)`
const accepts = (target: Target, profile: Profile) =>
  target === 'auto' || (target === 'fullstack') === (profile === fullStack)

type Project = { target?: Target; id: string; revision: number; latest: string | null; seq: number }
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
  retry_of: string | null
  task: string
  deadline: Date
  state: Status
  used: number
  fingerprint: string
  request: string
}
type Prepare<T> = (task: Task, input: Input, base?: ProjectBase) => T
export type Lease = { run: string; owner: string; worker: string }
export type Checkpoint = { input: string; raw: string; issue?: string; npmLock?: NpmLock }
/** Fence all background writes, including completion, against a newer worker. */
async function fence(c: Sql, id: string, worker: string) {
  const hit = await c.query(
    'SELECT run FROM jobs WHERE run=$1 AND worker=$2 AND lease>clock_timestamp() FOR UPDATE',
    [id, worker],
  )
  ensure(hit.rows.length, 'REVOKED', 409)
}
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

const retryable = ['failed', 'cancelled', 'interrupted', 'stopped']
const retryCommand =
  /^(?:请\s*)?(?:重试(?:上次)?(?:任务)?|重新尝试|再试(?:一次|一下)|继续(?:上次任务|生成)?|retry|continue)[。！!.]*$/iu

/** Only prior results on the locked revision are eligible. Never replay code or user-supplied history. */
async function previousAttempts(
  c: Sql,
  owner: string,
  project: string,
  revision: number,
  retryTask?: string | null,
) {
  const { rows } = await c.query<{
    id: string
    goal: string
    state: Status
    task: string
    question: string | null
    reply: string | null
    payload: { reason?: string; message?: string; tools?: NonNullable<Attempt['failure']>[] }
  }>(
    `SELECT r.id,r.goal,r.state,r.task,r.question,r.reply,e.payload
       FROM b1.events e JOIN b1.runs r ON r.project=e.project AND r.id=e.run
      WHERE r.owner=$1 AND r.project=$2 AND r.revision=$3
        AND e.payload->>'kind'='result' AND e.payload->>'state' IN
          ('failed','cancelled','interrupted','stopped','unsupported')
      ORDER BY (r.task=$4::uuid) DESC, e.seq DESC LIMIT 8`,
    [owner, project, revision, retryTask ?? null],
  )
  return rows
}

/** Keep the latest outcome of each distinct attempt and clip optional history before model metering. */
function summarizeAttempts(rows: Awaited<ReturnType<typeof previousAttempts>>): Attempt[] {
  const unique = new Map<string, Attempt>()
  for (const row of rows) {
    const key = JSON.stringify([row.goal, row.question, row.reply])
    if (unique.has(key)) continue
    const failure = row.payload.tools?.findLast((t) => !!t.code)
    unique.set(key, {
      goal: row.goal,
      state: row.state,
      ...(row.reply && row.question ? { question: row.question, answer: row.reply } : {}),
      ...(row.payload.reason ? { reason: row.payload.reason } : {}),
      ...(row.payload.message ? { message: row.payload.message } : {}),
      ...(failure ? { failure } : {}),
    })
    if (unique.size === 3) break
  }
  return [...unique.values()].reverse()
}

/** All service instances acquire locks in owner, project, run order. No model I/O inside SQL. */
export class ProjectStore {
  constructor(
    private readonly db: Database,
    readonly background: boolean | 'unified' = false,
  ) {}

  get unified() {
    return this.background === 'unified'
  }
  /** Select a project's immutable execution boundary, including before its first draft. */
  private async target(c: Sql, project: string): Promise<Target> {
    if (!this.unified) return 'browser'
    const row = (
      await c.query<{ target: Target }>(
        `SELECT ${resolvedTarget} AS target FROM b1.projects p WHERE p.id=$1`,
        [project],
      )
    ).rows[0]
    ensure(row?.target, 'NOT_FOUND', 404)
    return row.target
  }

  /** Forget temporary source and checkpoints after the run or anonymous session expires. */
  async clearExpired() {
    ensure(this.unified, 'CONFIG')
    await this.db.transaction(async (c) => {
      await c.query(`WITH expired AS (
          UPDATE jobs j SET replies='[]',inflight=false
          FROM b1.runs r JOIN b1.owners o ON r.owner=o.id
          WHERE j.run=r.id AND (j.phase='review' OR j.replies<>'[]'::jsonb)
            AND (r.deadline<=clock_timestamp() OR o.expires<=clock_timestamp() OR r.state<>'running')
          RETURNING j.run
       ) DELETE FROM reviews WHERE approved IS NULL AND run IN (SELECT run FROM expired)`)
    })
  }

  /** Claim only jobs registered by this deployment. A lost worker has a short lease. */
  async claim(): Promise<Lease | undefined> {
    ensure(this.background, 'CONFIG')
    return this.db.transaction(async (c) => {
      const worker = randomUUID()
      const job = (
        await c.query<{ run: string; owner: string }>(`
      SELECT j.run,r.owner FROM jobs j JOIN b1.runs r ON r.id=j.run
      JOIN b1.owners o ON o.id=r.owner WHERE o.expires>clock_timestamp() AND r.state='running'
      AND (j.phase<>'review' OR r.deadline<=clock_timestamp())
      AND (j.lease IS NULL OR j.lease<=clock_timestamp())
      ORDER BY r.created LIMIT 1 FOR UPDATE OF j SKIP LOCKED`)
      ).rows[0]
      if (!job) return
      await c.query(
        "UPDATE jobs SET worker=$2,lease=clock_timestamp()+interval '60 seconds',phase='recover' WHERE run=$1",
        [job.run, worker],
      )
      return { ...job, worker }
    })
  }

  /** Serialize lease updates with cancellation and deadline expiry. */
  async withJob<T>(job: Lease, work: (c: Sql, row: Row) => Promise<T>) {
    return this.transaction(job.owner, async (c) => {
      const row = await findRun(c, job.owner, job.run)
      const { current } = await lockProject(c, job.owner, row.project)
      if (current?.id !== job.run || current.state !== 'running') return undefined
      await fence(c, job.run, job.worker)
      return work(c, current)
    })
  }
  /** Persist a validated selection under the worker lease. Replays may only confirm it. */
  async selectRuntime(job: Lease, profile: Profile): Promise<void> {
    ensure(this.unified, 'CONFIG')
    const selected = await this.withJob(job, async (c, r) => {
      ensure(accepts(await this.target(c, r.project), profile), 'TARGET')
      const result = await c.query(
        'UPDATE jobs SET profile=$2 WHERE run=$1 AND (profile IS NULL OR profile=$2) RETURNING run',
        [job.run, profile],
      )
      ensure(result.rows.length, 'STACK_CONFLICT')
      return true
    })
    ensure(selected, 'REVOKED')
  }

  /** Authorize an operator against a live run, following the same lock order as cancellation. */
  async withReview<T>(
    run: string,
    allowed: (owner: string) => boolean,
    work: (c: Sql, turn: number) => Promise<T>,
  ) {
    ensure(this.unified, 'CONFIG')
    const row = await this.db.transaction(
      async (c) =>
        (
          await c.query<{ owner: string; project: string }>(
            'SELECT r.owner,r.project FROM jobs j JOIN b1.runs r ON r.id=j.run WHERE j.run=$1',
            [run],
          )
        ).rows[0],
    )
    ensure(row && allowed(row.owner), 'NOT_FOUND', 404)
    return this.transaction(row.owner, async (c) => {
      const { current } = await lockProject(c, row.owner, row.project)
      ensure(
        current?.id === run &&
          current.state === 'running' &&
          accepts(await this.target(c, row.project), fullStack),
        'STALE',
        409,
      )
      const job = (
        await c.query<{ turn: number }>(
          "SELECT turn FROM jobs WHERE run=$1 AND phase='review' AND profile='atom-react-node-v1' AND lease IS NULL FOR UPDATE",
          [run],
        )
      ).rows[0]
      ensure(job, 'STALE', 409)
      return work(c, job.turn)
    })
  }

  /** Restore trusted inputs only. No browser-provided replay state is accepted. */
  async resume(job: Lease) {
    return this.withJob(job, async (c, r) => {
      const { replies, inflight, turn } = (
        await c.query<{ replies: Checkpoint[]; inflight: boolean; turn: number }>(
          'SELECT replies,inflight,turn FROM jobs WHERE run=$1',
          [job.run],
        )
      ).rows[0]!
      if (inflight || turn !== replies.length) return
      const base = r.base ? await loadSnapshot(c, r.project, r.base) : undefined
      const input: Input = {
        goal: r.goal,
        ...(r.question && r.reply
          ? { clarification: { question: r.question, answer: r.reply } }
          : {}),
      }
      if (this.unified) {
        const prior = await previousAttempts(c, job.owner, r.project, r.revision, r.retry_of)
        if (prior.length) input.recentAttempts = summarizeAttempts(prior)
      }
      const target = await this.target(c, r.project)
      ensure(!base || (target !== 'auto' && accepts(target, base.profile)), 'TARGET')
      return {
        target,
        task: { id: r.task, used: r.used, goalHash: digest(r.goal) },
        input,
        base,
        replies,
      }
    })
  }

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
  async accept<T extends { id: string }>(
    owner: string,
    body: unknown,
    prepare: Prepare<T>,
    reviewed = false,
  ) {
    const cmd = parseSubmission(body, this.unified)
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
        if (this.unified)
          await c.query('INSERT INTO targets(project,target) VALUES($1,$2)', [id, cmd.target])
      } else if (this.unified) await this.target(c, id)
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
        let retryRun = 'retryOf' in action ? action.retryOf : undefined
        if (this.unified && 'goal' in action && retryCommand.test(action.goal.trim())) {
          const [previous] = await previousAttempts(c, owner, id, p.revision)
          if (previous && retryable.includes(previous.state)) retryRun = previous.id
        }
        if (retryRun) {
          const old = await findRun(c, owner, retryRun)
          ensure(
            old.project === id &&
              old.revision === p.revision &&
              old.base === p.latest &&
              retryable.includes(old.state),
            'RETRY',
            409,
          )
          input = {
            goal: old.goal,
            clarification:
              old.reply && old.question ? { question: old.question, answer: old.reply } : undefined,
          }
          retryOf = old.task
        } else {
          ensure('goal' in action, 'RETRY', 409)
          input = { goal: action.goal }
        }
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
      if (this.unified)
        await c.query('INSERT INTO jobs(run,profile) VALUES($1,$2)', [
          run.id,
          base?.profile ?? null,
        ])
      else if (this.background) await c.query('INSERT INTO jobs(run) VALUES($1)', [run.id])
      if (reviewed || this.background)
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
        (await c.query('SELECT registry FROM data WHERE project=$1', [row.project])).rows[0]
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
    reviewed?: { bundle: Bundle | undefined; worker?: string; npmLock?: NpmLock },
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
      if (this.background) {
        ensure(reviewed?.worker, 'REVOKED')
        await fence(c, run.id, reviewed.worker)
        await c.query("UPDATE jobs SET replies='[]',inflight=false,lease=NULL WHERE run=$1", [
          run.id,
        ])
      }
      const answer = run.answer
      let state: Status = 'failed'
      let snapshot
      if (status.reason === 'draft_requested') {
        ensure(run.projectDraft, 'MISSING_RESULT')
        if (this.unified) {
          const isServer = run.projectDraft.profile === fullStack
          ensure(accepts(await this.target(c, row.project), run.projectDraft.profile), 'TARGET')
          ensure(
            (
              await c.query('SELECT 1 FROM jobs WHERE run=$1 AND profile=$2', [
                run.id,
                run.projectDraft.profile,
              ])
            ).rows.length,
            'STACK_CONFLICT',
          )
          const fixed = reviewed?.bundle?.api === managedApi
          ensure(fixed === (isServer && managed(run.projectDraft.candidate)), 'BAD_RELEASE')
          if (isServer && !fixed)
            ensure(
              (
                await c.query(
                  'SELECT 1 FROM reviews WHERE run=$1 AND hash=$2 AND approved=true AND diagnostic IS NULL',
                  [run.id, run.projectDraft.candidate.inputHash],
                )
              ).rows.length,
              'NOT_APPROVED',
            )
        }
        const sourceHash = run.projectDraft.candidate.inputHash
        const npmLock = readLock(sourceHash, reviewed?.npmLock)
        ensure(
          !npmLock ||
            (run.projectDraft.profile !== fullStack && reviewed?.bundle?.api === 'browser-only'),
          'NPM_LOCK',
        )
        snapshot = await saveSnapshot(c, current, run.projectDraft, npmLock)
        if (reviewed)
          await persistBundle(c, row.project, npmLock?.buildHash ?? sourceHash, reviewed.bundle)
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
        AND EXISTS (SELECT 1 FROM b1.owners WHERE id=$5 AND expires>clock_timestamp())
        RETURNING id, floor(extract(epoch FROM (clock_timestamp()-created))*1000)::int AS elapsed`,
        [run.id, state, run.task.used, state === 'waiting' ? answer!.message : null, owner],
      )
      ensure(update.rows.length, 'LEASE_EXPIRED', 409)
      const tools = status.events
        .filter((e) => e.tool)
        .map((e) => ({
          turn: e.turn,
          tool: e.tool,
          ...(e.failureCode
            ? { code: e.failureCode, diagnostic: e.importIssue, repairRequested: e.repairRequested }
            : {}),
        }))
      await append(c, current, {
        kind: 'result',
        origin: status.turns ? origin : 'platform',
        elapsedMs: this.unified ? update.rows[0]!.elapsed : status.events.at(-1)?.elapsedMs,
        corrections: status.events
          .filter((e) => e.correction)
          .map((e) => ({ turn: e.turn, issue: e.issue })),
        state,
        turns: status.turns,
        ...(reviewed && snapshot
          ? {
              built: true,
              ...(reviewed.bundle?.api === managedApi ? { managed: true } : {}),
              ...(this.background && run.projectDraft?.profile !== fullStack
                ? { browserOnly: true }
                : {}),
            }
          : {}),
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
  async stop(
    owner: string,
    id: string,
    state: 'cancelled' | 'interrupted' = 'cancelled',
    worker?: string,
  ) {
    uuid(id)
    return this.transaction(owner, async (c) => {
      const row = await findRun(c, owner, id)
      const { current } = await lockProject(c, owner, row.project)
      if (current?.id === id && (state === 'cancelled' || current.state === 'running')) {
        if (worker) await fence(c, id, worker)
        await terminate(c, current, state)
        if (this.unified)
          await c.query('DELETE FROM reviews WHERE run=$1 AND approved IS NULL', [id])
        if (this.background)
          await c.query("UPDATE jobs SET replies='[]',inflight=false,lease=NULL WHERE run=$1", [id])
      }
      return receipt(await findRun(c, owner, id))
    })
  }

  /** List only authorized projects, without sources or model data. */
  async list(owner: string) {
    return this.transaction(
      owner,
      async (c) =>
        (
          await c.query<Project & { state?: Status; phase?: string }>(
            `SELECT id,revision,latest,seq,updated,
            ${this.unified ? `${resolvedTarget} AS target,(SELECT j.phase FROM jobs j JOIN b1.runs r ON j.run=r.id WHERE r.project=p.id AND r.state='running' AND r.deadline>clock_timestamp()) AS phase,` : ''}
            ${this.background ? "(SELECT CASE WHEN state='running' AND deadline<=clock_timestamp() THEN 'interrupted' ELSE state END FROM b1.runs WHERE project=p.id ORDER BY created DESC LIMIT 1) AS state," : ''}
            (SELECT left(goal,72) FROM b1.runs WHERE project=p.id ORDER BY created LIMIT 1) AS title
           FROM b1.projects p WHERE owner=$1 ${this.unified ? 'AND EXISTS(SELECT 1 FROM targets WHERE project=p.id)' : ''} ORDER BY updated DESC,id`,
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
      if (this.unified) p.target = await this.target(c, id)
      const events = (
        await c.query<{ seq: number; payload: object }>(
          `SELECT seq,id,task,run,created,payload FROM b1.events
        WHERE project=$1 AND seq>$2 ORDER BY seq LIMIT 50`,
          [id, after],
        )
      ).rows
      return {
        project: p,
        active: current
          ? {
              ...receipt(current),
              ...(this.unified ? { deadline: current.deadline } : {}),
              ...(this.background && current.state === 'running'
                ? (
                    await c.query<{ phase: string; turn: number; profile?: Profile | null }>(
                      `SELECT phase,turn${this.unified ? ',profile' : ''} FROM jobs WHERE run=$1`,
                      [current.id],
                    )
                  ).rows[0]
                : {}),
            }
          : null,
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
