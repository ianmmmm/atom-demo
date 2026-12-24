import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Gateway, newToken } from './store.ts'
import type { Write } from './domain.ts'

/** Exercise a real, separately limited DB pool. No public request can trigger this fault. */
export async function outageTest(
  connectionString: string,
  admin: Pool,
): Promise<void> {
  const limited = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 450,
  })
  limited.on('error', () => console.error('check connection interrupted'))
  const api = new Gateway(limited),
    token = newToken()
  let project: string | undefined
  try {
    const p = await api.open(token, true, 'current')
    project = p.project
    const w: Write = {
      id: randomUUID(),
      revision: 0,
      action: { kind: 'add', title: 'pool-check' },
    }
    const commit = () => api.write(token, p.preview, p.project, w)
    const held = await limited.connect()
    try {
      await Promise.all([
        assert.rejects(api.open(token, false, 'current'), /timeout/i),
        assert.rejects(commit(), /timeout/i),
      ])
    } finally {
      held.release()
    }
    assert.equal((await api.open(token, false, 'current')).state.revision, 0)
    const r = await commit()
    assert.deepEqual(await commit(), r)
    const { state } = await api.open(token, false, 'current')
    assert.equal(state.revision, 1)
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0]?.id, w.id)
    console.info(
      'P6 pool timeout read/write rejected; recovery 0 -> 1; retry count 1',
    )
  } finally {
    await limited.end()
    if (project)
      await admin.query('DELETE FROM a0p.projects WHERE id=$1', [project])
  }
}
