import { randomUUID } from 'node:crypto'
import { digest, ensure, Fault, fields, record } from '../server/agent/guard.ts'
import { candidate, TEMPLATE } from '../server/execution/candidate.ts'
import { catalog, parseAction, type Sample } from '../validation/m2/b2c/policy.ts'
import type { ProjectStore } from './store.ts'

const origin = 'https://atom-b2-direct.onrender.com'
// Reviewed C1 deployment 05dd632. Pin both the joint release and the browser payload.
export const approved = {
  todo1: [
    'd9251c4fbf330a7f0a8232f4c52230c4cf751ec4593a3a4b0a101d6bf16b1217',
    '6c21d6e1eb70be4e2676734b41529456d9136260184cb4df33fbf3d4b929d05b',
  ],
  todo2: [
    '24c6bc2806400bbfb2d24b87426fc8aa047cf266b9d327494b2536305f817699',
    '95e095b8dcb6f2dcee56ca11787b6c456b1ceaf5eb2fd0b3d82a1af92b97d781',
  ],
  book1: [
    'c278c470f181ece8b6c6cc400a06823f55643aa040173c528baeae1467e91c07',
    '0e6e3bc1c4b809af82b7fd617f7bd42d698789e243f2badba1d4e2e03065a138',
  ],
  book2: [
    '29acdb1f117aecf6c84deb814299ddb087b1bd58cb5f5dc89680cfac00b30c28',
    '1d9ff886e7feb05c9c72d2e8cb0a29fdff3f729c48c285ef4071885771870d17',
  ],
} as const

type Trial = { cookie: string; epoch: string; last: number }
type Draft = Awaited<ReturnType<ProjectStore['snapshot']>>

/** Resolve only a server-owned, statically checked, byte-identical snapshot. */
export function reviewed(draft: Draft): Sample {
  const { profile, candidate: input, evidence } = draft
  const name = (Object.keys(catalog) as Sample[]).find((k) => catalog[k] === input.inputHash)
  ensure(
    name &&
      profile === TEMPLATE &&
      evidence.ok &&
      evidence.template === TEMPLATE &&
      evidence.policy === 'project-static-v1' &&
      evidence.inputHash === input.inputHash &&
      candidate(input.files).inputHash === input.inputHash,
    'NOT_REVIEWED',
    422,
  )
  return name
}

/** Keep one remote cookie per authorized project. No project credentials or sources leave B1. */
export class Preview {
  private readonly trials = new Map<string, Trial>()
  private readonly busy = new Set<string>()
  constructor(private readonly transport: typeof fetch = fetch) {}

  /** Permit an open or one revision-checked action after the caller has authenticated the draft. */
  async request(owner: string, project: string, draft: Draft, input: unknown) {
    const sample = reviewed(draft)
    const [release, browserHash] = approved[sample]
    const key = digest(JSON.stringify([owner, project]))
    const now = Date.now()
    for (const [id, trial] of this.trials)
      if (!this.busy.has(id) && now - trial.last > 1800000) this.trials.delete(id)
    const trial = this.trials.get(key)
    ensure(record(input))
    const open = !Object.hasOwn(input, 'action')
    fields(input, open ? [] : ['action', 'revision', 'binding'])
    const bind = (t: Trial) => digest(JSON.stringify([t.epoch, draft.id, release]))
    let body: object = { sample }
    if (!open) {
      ensure(trial && input.binding === bind(trial), 'STALE_PREVIEW', 409)
      ensure(Number.isSafeInteger(input.revision) && Number(input.revision) >= 0)
      body = {
        sample,
        release,
        revision: input.revision,
        action: parseAction(sample, input.action),
      }
    }
    ensure(!this.busy.has(key) && this.busy.size < 12, 'PREVIEW_BUSY', 429)
    ensure(trial || this.trials.size < 300, 'CAPACITY', 429)
    this.busy.add(key)
    try {
      const response = await this.transport(origin + (open ? '/open' : '/call'), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(open ? 65000 : 16000),
        headers: {
          origin,
          'content-type': 'application/json',
          ...(trial ? { cookie: trial.cookie } : {}),
        },
        body: JSON.stringify(body),
      })
      if (response.status === 401 || response.status === 409) throw new Fault('STALE_PREVIEW', 409)
      if (response.status === 429) throw new Fault('PREVIEW_BUSY', 429)
      ensure(response.ok, 'PREVIEW_DOWN', 503)
      const result: unknown = await response.json()
      ensure(
        record(result) &&
          result.sample === sample &&
          result.release === release &&
          typeof result.revision === 'number' &&
          Number.isSafeInteger(result.revision) &&
          result.revision >= 0,
        'BAD_RELEASE',
        502,
      )
      const { revision, client, style, rows } = result
      if (open) {
        ensure(
          typeof client === 'string' &&
            typeof style === 'string' &&
            digest(JSON.stringify([client, style])) === browserHash,
          'BAD_RELEASE',
          502,
        )
        const token = response.headers.get('set-cookie')
        const cookie = token?.match(/^(__Host-b2c=[a-f0-9]{64});/)?.[1]
        ensure(!token || cookie, 'BAD_RELEASE', 502)
        const current = cookie ? { cookie, epoch: randomUUID(), last: now } : trial
        ensure(current, 'PREVIEW_DOWN', 503)
        current.last = Date.now()
        this.trials.set(key, current)
        return { binding: bind(current), revision, client, style }
      }
      ensure(
        trial &&
          Array.isArray(rows) &&
          rows.length <= 50 &&
          record(input.action) &&
          revision === Number(input.revision) + (input.action.type === 'list' ? 0 : 1),
        'BAD_RELEASE',
        502,
      )
      trial.last = Date.now()
      return { revision, rows }
    } catch (e) {
      if (e instanceof Fault) throw e
      throw new Fault('PREVIEW_DOWN', 503)
    } finally {
      this.busy.delete(key)
    }
  }
}
