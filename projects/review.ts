import { ensure, fields, record } from '../server/agent/guard.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import { uuid } from './submission.ts'
import type { Lease, ProjectStore } from './store.ts'
import type { Dynamic } from './dynamic.ts'

type Review = {
  hash: string
  approved: boolean | null
  diagnostic: string | null
  files: Candidate['files'] | null
}

/** Persist an exact check decision. Park the lease rather than blocking the worker during human review. */
async function reviewStep(store: ProjectStore, job: Lease, turn: number, source: Candidate) {
  const result = await store.withJob(job, async (c) => {
    const prior = (
      await c.query<Review>(
        'SELECT hash,approved,diagnostic FROM reviews WHERE run=$1 AND turn=$2',
        [job.run, turn],
      )
    ).rows[0]
    if (prior) {
      ensure(prior.hash === source.inputHash && prior.approved === true, 'NOT_APPROVED')
      if (!prior.diagnostic) await c.query("UPDATE jobs SET phase='build' WHERE run=$1", [job.run])
      return { approved: true as const, diagnostic: prior.diagnostic }
    }
    const parked = await c.query(
      "UPDATE jobs SET phase='review',worker=NULL,lease=NULL WHERE run=$1 AND turn=$2 AND profile='atom-react-node-v1' AND NOT inflight RETURNING run",
      [job.run, turn],
    )
    ensure(parked.rows.length, 'REPLAY_MISMATCH')
    await c.query('INSERT INTO reviews(run,turn,hash,files) VALUES($1,$2,$3,$4)', [
      job.run,
      turn,
      source.inputHash,
      JSON.stringify(source.files),
    ])
    return { approved: false as const }
  })
  ensure(result, 'REVOKED')
  return result
}

/** A separate credential grants review of one pending candidate, never model access or file replacement. */
export async function decideReview(
  store: ProjectStore,
  reviewer: Dynamic,
  allowed: (owner: string) => boolean,
  header: string | undefined,
  input: unknown,
) {
  reviewer.authenticate(header)
  ensure(record(input), 'REQUEST')
  const { run } = input
  uuid(run)
  const deciding = Object.hasOwn(input, 'approved')
  fields(input, deciding ? ['run', 'turn', 'hash', 'approved'] : ['run'])
  return store.withReview(run, allowed, async (c, turn) => {
    const row = (
      await c.query<Review>(
        'SELECT hash,files FROM reviews WHERE run=$1 AND turn=$2 AND approved IS NULL FOR UPDATE',
        [run, turn],
      )
    ).rows[0]
    ensure(row?.files, 'STALE', 409)
    if (!deciding) return { run, turn, source: { inputHash: row.hash, files: row.files } }
    ensure(
      input.turn === turn && input.hash === row.hash && typeof input.approved === 'boolean',
      'STALE',
      409,
    )
    await c.query('UPDATE reviews SET approved=$3,files=NULL WHERE run=$1 AND turn=$2', [
      run,
      turn,
      input.approved,
    ])
    await c.query("UPDATE jobs SET phase='queued' WHERE run=$1", [run])
    return { accepted: true }
  })
}

/** Validate the declaration first. Replay a failed check's diagnostic without running the old code again. */
export async function buildReviewed(
  store: ProjectStore,
  reviewer: Dynamic,
  job: Lease,
  turn: number,
  source: Candidate,
  base: Candidate | undefined,
  signal: AbortSignal,
  suspend: () => void,
) {
  let dispatched = false
  const result = await reviewer.build(
    job.run,
    source,
    signal,
    base,
    await store.registry(job.owner, job.run),
    async () => {
      const step = await reviewStep(store, job, turn, source)
      if (!step.approved) {
        suspend()
        return ''
      }
      if (step.diagnostic) return { ok: false as const, diagnostic: step.diagnostic }
      dispatched = true
      return source.inputHash
    },
  )
  if (dispatched && !result.ok) {
    await store.withJob(job, (c) =>
      c.query('UPDATE reviews SET diagnostic=$3 WHERE run=$1 AND turn=$2 AND approved', [
        job.run,
        turn,
        result.diagnostic,
      ]),
    )
  }
  return result
}
