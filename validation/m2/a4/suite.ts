import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { Gateway } from './gateway.ts'
import { manifest, unpack } from '../a3/protocol.ts'
import { PreviewError } from '../../../server/execution/preview.ts'

export type Evidence = {
  name: string
  passed: boolean
  ms: number
  facts: Record<string, string | number | boolean>
}
/** Run one isolated synthetic project. Stop on the first unmet precondition. */
export async function suite(db: Pool, bytes: Buffer, report: Evidence[]) {
  const g = new Gateway(db, bytes)
  const owner = { project: randomUUID(), actor: randomUUID() }
  const reader = randomUUID()
  const test = async (name: string, body: () => Promise<Evidence['facts']>) => {
    const start = Date.now()
    const item: Evidence = { name, passed: false, ms: 0, facts: {} }
    report.push(item)
    try {
      item.facts = await body()
      item.passed = true
    } finally {
      item.ms = Date.now() - start
    }
  }
  const denied = async (p: Promise<unknown>, reason: string) =>
    assert.rejects(p, (e) => e instanceof PreviewError && e.message === reason)
  const add = { type: 'add', title: 'sample' } as const
  try {
    const role = await g.create(owner)
    assert.equal(role, 'a4_app')
    const current = await g.issue(owner, owner.actor, 'current')
    const baseline = await g.call(current, add)
    const toggle = { type: 'toggle', id: baseline.rows[0]!.id } as const
    assert.equal(baseline.revision, 1)
    await test('access', async () => {
      const before = g.starts
      await denied(g.call({ ...current, actor: reader }), 'DENIED')
      await denied(g.issue({ ...owner, actor: reader }, reader, 'read'), 'DENIED')
      await denied(g.issue(owner, reader, 'current'), 'DENIED')
      assert.equal(g.starts, before)
      const guest = await g.issue(owner, reader, 'read')
      assert.deepEqual(await g.call(guest), baseline)
      await denied(g.call(guest, toggle), 'DENIED')
      const pending = await g.prepare(guest, { type: 'list' })
      await g.close(owner, guest)
      await denied(g.settle(pending), 'CLOSED')
      await denied(g.call(guest), 'CLOSED')
      assert.deepEqual(await g.call(current), baseline)
      return { role, denials: 6, sharedRevision: baseline.revision, revokedBeforeDelivery: true }
    })
    for (const mode of ['history', 'trial'] as const)
      await test(mode, async () => {
        const a = await g.issue(owner, owner.actor, mode)
        const b = await g.issue(owner, owner.actor, mode)
        const changed = await g.call(a, toggle)
        assert.equal(changed.rows[0]?.done, true)
        assert.deepEqual(await g.call(a), changed)
        const other = await g.call(b)
        assert.deepEqual(other.rows, baseline.rows)
        assert.equal(other.revision, 0)
        assert.deepEqual(await g.call(current), baseline)
        await g.close(owner, a)
        await denied(g.call(a), 'CLOSED')
        return { copyChanged: true, otherUnchanged: true, formalRevision: baseline.revision }
      })
    await test('integrity', async () => {
      const original = unpack(bytes)
      const mutations = [
        { ...original, client: [original.client[0] + ' ', original.client[1]] },
        { ...original, server: original.server + ' ' },
        { ...original, source: [] },
      ]
      for (const p of mutations) {
        const broken = new Gateway(db, Buffer.from(JSON.stringify(p)))
        await assert.rejects(broken.call(current, add), { message: 'ARTIFACT' })
        assert.equal(broken.starts, 0)
      }
      assert.deepEqual(await g.call(current), baseline)
      return { rejected: mutations.length, workersStarted: 0, formalRevision: 1 }
    })
    await test('conflict', async () => {
      const first = await g.prepare(current, toggle)
      const second = await g.prepare(current, add)
      const results = await Promise.allSettled([g.settle(first), g.settle(second)])
      const rejected = results.filter((r) => r.status === 'rejected')
      assert.equal(rejected.length, 1)
      assert.ok(
        rejected[0]!.reason instanceof PreviewError && rejected[0]!.reason.message === 'CONFLICT',
      )
      const result = await g.call(current)
      assert.equal(result.revision, 2)
      const winner = results[0]!.status === 'fulfilled' ? first : second
      assert.deepEqual(result.rows, winner.rows)
      return { startedAt: 1, committed: 1, conflicts: 1, revision: result.revision }
    })
    await test('late', async () => {
      const before = await g.call(current)
      const pending = await g.prepare(current, add)
      const version = await g.advance(owner, 3, before.revision)
      await denied(g.settle(pending), 'STALE_VERSION')
      await denied(g.call(current, add), 'STALE_VERSION')
      await denied(g.advance(owner, 3, before.revision), 'CONFLICT')
      const reopened = await g.issue(owner, owner.actor, 'current')
      const after = await g.call(reopened)
      assert.deepEqual(after, { ...before, version: 4 })
      const next = await g.call(reopened, add)
      assert.equal(next.revision, 3)
      assert.deepEqual(await g.call(reopened), next)
      return {
        version,
        sameRelease: true,
        staleRejected: true,
        afterReject: after.revision,
        afterNewWrite: next.revision,
      }
    })
    return { workers: g.starts, client: manifest.client, server: manifest.server }
  } finally {
    await db.query('DELETE FROM a4.projects WHERE project=$1 AND owner=$2', [
      owner.project,
      owner.actor,
    ])
  }
}
