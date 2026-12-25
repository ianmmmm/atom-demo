import {
  command,
  validate,
  extend,
  projectRows,
  mergeRows,
  type Contract,
} from '../server/execution/collection.ts'
import { fullStack } from '../server/agent/profiles.ts'
import { readDraftData, writeDraftData, type DraftData } from './draft-data.ts'
import { frontendAsset } from './frontend.ts'
import { Dynamic } from './dynamic.ts'
import { randomUUID } from 'node:crypto'
import { digest, ensure, fields, record, Fault } from '../server/agent/guard.ts'
import { compareFiles } from '../server/agent/drafts.ts'
import type { Row } from '../server/execution/direct/execute.ts'
import { parseAction, verify, type Action, type Sample } from '../validation/m2/b2c/policy.ts'
import { approved, reviewed } from './preview.ts'
import { lockProject, type ProjectStore } from './store.ts'
import { loadSnapshot } from './snapshots.ts'
import { uuid } from './submission.ts'
import type { Sql } from './db.ts'

type Draft = Awaited<ReturnType<typeof loadSnapshot>>
type State = {
  draftData?: DraftData
  records: Row[]
  revision: number
  family: string
  head: number
  version: number
  latest: string
}
type View = {
  owner: string
  project: string
  draft: string
  sample: Sample | 'collection' | 'browser'
  state: State
  rows: Row[]
  revision: number
  until: number
  ready: boolean
  busy: boolean
}
type Receipt = { revision: number; version?: number; snapshot?: string }
type PreviewAsset = { client: string; style: string }
export interface Runner<A = Action, S = Sample> {
  open(sample: S): Promise<PreviewAsset>
  execute(sample: S, rows: Row[], action: A): Promise<{ rows: Row[]; value: unknown }>
}

/** Only the dedicated Render service receives the runner credential, never the browser or child. */
export function remoteRunner(host?: string, token?: string): Runner {
  ensure(host && /^[a-z0-9-]+\.onrender\.com$/.test(host) && token && token.length >= 32, 'CONFIG')
  async function send(sample: Sample, params?: object) {
    const [release] = approved[sample]
    try {
      const res = await fetch('https://' + host + (params ? '/execute' : '/open'), {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({ sample, release, ...params }),
        signal: AbortSignal.timeout(65000),
      })
      ensure(res.status !== 429, 'PREVIEW_BUSY', 429)
      ensure(res.ok, 'PREVIEW_DOWN', 503)
      const result: unknown = await res.json()
      ensure(record(result) && result.release === release, 'BAD_RELEASE', 502)
      return result
    } catch (e) {
      if (e instanceof Fault) throw e
      throw new Fault('PREVIEW_DOWN', 503)
    }
  }
  return {
    async open(sample) {
      const { client, style } = await send(sample)
      ensure(
        typeof client === 'string' &&
          typeof style === 'string' &&
          digest(JSON.stringify([client, style])) === approved[sample][1],
        'BAD_RELEASE',
        502,
      )
      return { client, style }
    },
    async execute(sample, rows, action) {
      const result = await send(sample, { rows, action })
      ensure(Array.isArray(result.rows), 'BAD_RELEASE', 502)
      return { rows: result.rows, value: result.value }
    },
  }
}

const family = (sample: Sample | 'collection' | 'browser') =>
  sample === 'browser'
    ? 'browser'
    : sample === 'collection'
      ? 'collection'
      : sample.startsWith('book')
        ? 'book'
        : 'todo'
const live = (s: State) => s.head > 0 && s.version === s.head
const stale = (ok: unknown) => ensure(ok, 'STALE_PREVIEW', 409)

/** Resolve the current version and data under the project lock. No network calls while locked. */
async function state(
  c: Sql,
  project: string,
  draft: Draft,
  sample: Sample | 'collection' | 'browser',
  release: string,
  unified: boolean,
): Promise<State> {
  const row = (
    await c.query<State & { release: string | null }>(
      `
    SELECT p.latest,coalesce(d.revision,0) revision,coalesce(d.records,'[]'::jsonb) records,
      coalesce(d.family,$3) family,coalesce(v.number,0) version,v.release,
      coalesce((SELECT max(number) FROM versions WHERE project=p.id),0) head
    FROM b1.projects p LEFT JOIN data d ON d.project=p.id
    LEFT JOIN versions v ON v.project=p.id AND v.snapshot=$2
    WHERE p.id=$1`,
      [project, draft.id, family(sample)],
    )
  ).rows[0]!
  ensure(
    row.family === family(sample) && (!row.version || row.release === release),
    'BAD_RELEASE',
    409,
  )
  if (unified && sample === 'collection' && !row.version && row.latest === draft.id)
    row.draftData = await readDraftData(c, project, row.head, row.records)
  return row
}

async function prior(c: Sql, project: string, operation: string, fingerprint: string) {
  const hit = (
    await c.query<{ fingerprint: string; result: Receipt }>(
      'SELECT fingerprint,result FROM receipts WHERE project=$1 AND operation=$2',
      [project, operation],
    )
  ).rows[0]
  ensure(!hit || hit.fingerprint === fingerprint, 'REQUEST_CONFLICT', 409)
  return hit?.result
}

async function save(
  c: Sql,
  project: string,
  operation: string,
  fingerprint: string,
  result: Receipt,
) {
  await c.query('INSERT INTO receipts(project,operation,fingerprint,result) VALUES($1,$2,$3,$4)', [
    project,
    operation,
    fingerprint,
    JSON.stringify(result),
  ])
  return result
}

/** Restore by pointing a new editor snapshot at immutable blobs and requirements from the source. */
async function promote(
  c: Sql,
  owner: string,
  project: string,
  draft: Draft,
  s: State,
  release: string,
  operation: string,
  spec?: Contract,
  includeDraft = false,
) {
  const { p, current } = await lockProject(c, owner, project)
  ensure(!current, 'BUSY', 409)
  ensure(s.head < 64 && !live(s), 'CAPACITY', 409)
  const number = s.head + 1
  let snapshot = draft.id
  let run = draft.evidence.runId
  let card
  if (s.version) {
    ensure(p.latest && p.revision < 64, 'CAPACITY', 429)
    const previous = await loadSnapshot(c, project, p.latest)
    const changes = compareFiles(previous.candidate, draft.candidate)
    snapshot = randomUUID()
    run = randomUUID()
    await c.query(
      `INSERT INTO b1.runs(id,owner,project,task,request,fingerprint,revision,base,goal,used,state)
      VALUES($1,$2,$3,$1,$4,$5,$6,$7,$8,0,'saved')`,
      [
        run,
        owner,
        project,
        'restore:' + operation,
        digest(operation),
        p.revision,
        p.latest,
        '恢复 V' + s.version,
      ],
    )
    await c.query(
      `INSERT INTO b1.snapshots(project,id,run,revision,parent,profile,hash,manifest,materials,evidence,changes)
      SELECT project,$1,$2,$3,$4,profile,hash,manifest,materials,evidence,$5
      FROM b1.snapshots WHERE project=$6 AND id=$7`,
      [snapshot, run, p.revision + 1, p.latest, JSON.stringify(changes), project, draft.id],
    )
    await c.query('UPDATE b1.projects SET latest=$1,revision=revision+1 WHERE id=$2', [
      snapshot,
      project,
    ])
    card = {
      id: snapshot,
      revision: p.revision + 1,
      profile: draft.profile,
      changes: changes.map(({ path, kind }) => ({ path, kind })),
    }
  } else {
    stale(p.latest === draft.id)
    if (!s.head)
      await c.query('INSERT INTO data(project,family) VALUES($1,$2) ON CONFLICT DO NOTHING', [
        project,
        s.family,
      ])
  }
  if (includeDraft) {
    ensure(
      spec && !s.version && s.draftData?.revision && !s.draftData.conflict,
      'DRAFT_CONFLICT',
      409,
    )
    ensure(s.revision < 1000, 'CAPACITY', 429)
    const updated = await c.query(
      'UPDATE data SET records=$1,revision=revision+1 WHERE project=$2 AND revision=$3 RETURNING revision',
      [JSON.stringify(s.draftData.records), project, s.revision],
    )
    stale(updated.rows.length)
  }
  if (spec) {
    const previous = (await c.query('SELECT registry FROM data WHERE project=$1', [project]))
      .rows[0]!
    const registry = extend(previous.registry, spec)
    await c.query('UPDATE data SET registry=$1 WHERE project=$2', [
      JSON.stringify(registry),
      project,
    ])
  }
  await c.query(
    'INSERT INTO versions(project,number,snapshot,restored,release) VALUES($1,$2,$3,$4,$5)',
    [project, number, snapshot, s.version || null, release],
  )
  const event = {
    kind: 'result',
    origin: 'platform',
    state: 'version',
    version: number,
    target: snapshot,
    restored: s.version || null,
    snapshot: card,
    message:
      s.family === 'browser'
        ? s.version
          ? '已从 V' + s.version + ' 恢复为 V' + number + '，后续版本已保留。'
          : '已采用为 V' + number + '。'
        : s.version
          ? '已从 V' + s.version + ' 恢复为 V' + number + '，保留最新数据。'
          : includeDraft
            ? '已采用为 V' + number + '，云端草稿数据已一并保存。'
            : s.draftData
              ? '已采用为 V' + number + '，保留正式数据。'
              : '已采用为 V' + number + '，试用改动未合并。',
  }
  await c.query(
    `WITH next AS (UPDATE b1.projects SET seq=seq+1,updated=clock_timestamp() WHERE id=$1 RETURNING seq)
    INSERT INTO b1.events(project,seq,id,run,task,payload)
    SELECT $1,next.seq,$2,r.id,r.task,$3 FROM next,b1.runs r WHERE r.id=$4`,
    [project, randomUUID(), JSON.stringify(event), run],
  )
  return { version: number, snapshot, revision: s.revision + Number(includeDraft) }
}

/** Every preview binds a single immutable draft. Live and draft writes have separate revisions. */
export class Versions {
  private views = new Map<string, View>()
  constructor(
    private store: ProjectStore,
    private runner: Runner | Dynamic | 'browser',
  ) {}
  private locked<T>(owner: string, project: string, work: (c: Sql) => Promise<T>) {
    return this.store.transaction(owner, async (c) => {
      await lockProject(c, owner, project)
      return work(c)
    })
  }
  async request(owner: string, project: string, draft: Draft, input: unknown) {
    const backend = this.store.unified && draft.profile !== fullStack ? 'browser' : this.runner
    if (this.store.unified)
      ensure(backend === 'browser' || (backend instanceof Dynamic && backend.collections), 'CONFIG')
    const browser =
      backend === 'browser'
        ? await this.locked(owner, project, (c) =>
            frontendAsset(c, project, draft.profile, draft.candidate, draft.evidence.npmLock),
          )
        : undefined
    const dynamic =
      backend instanceof Dynamic
        ? await this.locked(owner, project, (c) => backend.resolve(c, project, draft.candidate))
        : undefined
    const spec = dynamic?.spec
    const sample = browser ? 'browser' : spec ? 'collection' : dynamic ? 'todo1' : reviewed(draft)
    const release =
      browser?.release ??
      dynamic?.release ??
      (sample !== 'browser' && sample !== 'collection' ? approved[sample][0] : undefined)
    ensure(release, 'BAD_RELEASE')
    const now = Date.now()
    for (const [key, v] of this.views) if (v.until <= now && !v.busy) this.views.delete(key)
    ensure(record(input))
    if (!Object.keys(input).length) {
      const asset =
        browser ??
        (dynamic
          ? await dynamic.runner.open(spec ? 'collection' : 'todo1')
          : await (backend as Runner).open(sample as Sample))
      const s = await this.locked(owner, project, (c) =>
        state(c, project, draft, sample, release, this.store.unified),
      )
      ensure(this.views.size < 512, 'CAPACITY', 429)
      const binding = randomUUID()
      const revision = s.draftData?.revision ?? s.revision
      this.views.set(binding, {
        owner,
        project,
        draft: draft.id,
        sample,
        state: s,
        rows: spec ? projectRows(spec, s.draftData?.records ?? s.records) : s.records,
        revision,
        until: Date.now() + 1800000,
        ready: !!browser,
        busy: false,
      })
      return {
        ...asset,
        ...(dynamic ? { reactForms: true } : {}),
        ...(dynamic?.managed ? { managed: true } : {}),
        binding,
        revision,
        ...(s.draftData ? { cloudDraft: true, conflict: s.draftData.conflict } : {}),
        head: s.head,
        version: s.version,
        mode: live(s) ? 'current' : s.version ? 'history' : 'trial',
        canAdopt: !s.version && s.latest === draft.id,
      }
    }
    const promotion = Object.hasOwn(input, 'promote')
    fields(input, ['binding', 'revision', 'operation', promotion ? 'promote' : 'action'])
    const { binding, operation, revision } = input
    uuid(binding)
    uuid(operation)
    const raw = promotion ? { type: 'list' } : input.action
    ensure(!browser || promotion, 'DENIED', 403)
    const action = browser
      ? { type: 'list' as const }
      : spec
        ? command(spec, raw)
        : parseAction(sample as Sample, raw)
    const includeDraft = promotion && input.promote === 'adoptWithData'
    if (promotion) ensure(input.promote === 'restore' || input.promote === 'adopt' || includeDraft)
    const fp = digest(JSON.stringify([owner, draft.id, binding, revision, input.promote, action]))
    const mutation = action.type !== 'list'
    const view = this.views.get(binding)
    if (promotion || mutation) {
      const receipt = await this.locked(owner, project, (c) => prior(c, project, operation, fp))
      if (receipt) return { ...receipt, replayed: true }
    }
    ensure(
      view &&
        view.owner === owner &&
        view.project === project &&
        view.draft === draft.id &&
        view.sample === sample &&
        view.until > Date.now() &&
        view.revision === revision,
      'STALE_PREVIEW',
      409,
    )
    const s = view.state
    ensure(!view.busy, 'PREVIEW_BUSY', 429)
    ensure(view.ready || (!promotion && !mutation), 'STALE_PREVIEW', 409)
    if (includeDraft) ensure(s.draftData?.revision && !s.draftData.conflict, 'DRAFT_CONFLICT', 409)
    if (promotion)
      stale(
        !live(s) &&
          (s.version
            ? input.promote === 'restore'
            : (includeDraft || input.promote === 'adopt') && s.latest === draft.id),
      )
    if (spec ? spec.actions[action.type]?.kind === 'add' : action.type === 'add')
      ensure(view.rows.length < 50, 'CAPACITY', 429)
    view.busy = true
    try {
      const rows =
        promotion && !includeDraft ? (spec ? projectRows(spec, s.records) : s.records) : view.rows
      const output = browser
        ? { rows, value: undefined }
        : dynamic
          ? await dynamic.runner.execute(spec ? 'collection' : 'todo1', rows, action)
          : await (backend as Runner).execute(sample as Sample, rows, action as Action)
      const next = browser
        ? rows
        : spec
          ? validate(spec, rows, action, output)
          : verify(sample as Sample, rows, action as Action, output)
      const canonical =
        spec && (live(s) || s.draftData) && mutation
          ? mergeRows(s.draftData?.records ?? s.records, next)
          : next
      const answer = await this.locked(owner, project, async (c) => {
        if (promotion || mutation) {
          const receipt = await prior(c, project, operation, fp)
          if (receipt) return { ...receipt, replayed: true }
        }
        const fresh = await state(c, project, draft, sample, release, this.store.unified)
        stale(fresh.draftData?.revision === s.draftData?.revision)
        stale(view.until > Date.now() && s.head === fresh.head && fresh.revision === s.revision)
        if (promotion) {
          stale(s.latest === fresh.latest)
          const result = await promote(
            c,
            owner,
            project,
            draft,
            s,
            release,
            operation,
            spec,
            includeDraft,
          )
          return save(c, project, operation, fp, result)
        }
        if (mutation && s.draftData) {
          await writeDraftData(c, project, s.head, s.records, s.draftData, canonical)
          await save(c, project, operation, fp, { revision: view.revision + 1 })
        }
        if (mutation && live(s)) {
          ensure(s.revision < 1000, 'CAPACITY', 429)
          const update = await c.query(
            'UPDATE data SET records=$1,revision=revision+1 WHERE project=$2 AND revision=$3 RETURNING revision',
            [JSON.stringify(canonical), project, s.revision],
          )
          stale(update.rows.length)
          await save(c, project, operation, fp, { revision: s.revision + 1 })
        }
        return { rows: next, revision: view.revision + Number(mutation) }
      })
      if ('rows' in answer) {
        view.ready = true
        view.rows = next
        view.revision = answer.revision
        if (mutation && s.draftData) {
          s.draftData.records = canonical
          s.draftData.revision = view.revision
        }
        if (live(s)) {
          if (mutation) s.records = canonical
          s.revision = view.revision
        }
      }
      return answer
    } finally {
      view.busy = false
    }
  }
}
