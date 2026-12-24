import { test } from 'node:test'
import assert from 'node:assert/strict'
import { authorize, recheck, type Grant } from '../server/execution/preview.ts'
const scope = { actor: 'owner', session: 'grant', project: 'p' }
const head = { owner: 'owner', project: 'p', version: 3, revision: 9, release: 'current' }
const grant: Grant = {
  ...head,
  revision: 0,
  id: 'grant',
  actor: 'owner',
  mode: 'current',
  expires: 50,
  closed: false,
}
const change = authorize(scope, head, grant, true, 10)
test('A4 • grants bind actor, session and project', () => {
  for (const patch of [{ actor: 'stranger' }, { session: 'other' }, { project: 'other' }])
    assert.throws(() => authorize({ ...scope, ...patch }, head, grant, false, 10), /DENIED/)
  assert.throws(
    () => authorize(scope, head, { ...grant, mode: 'unknown' as Grant['mode'] }, true, 10),
    /DENIED/,
  )
  assert.throws(() => authorize(scope, head, { ...grant, expires: NaN }, false, 10), /CLOSED/)
})
test('A4 • read grants never allow writes, revoke or expire during work', () => {
  const guest = { ...scope, actor: 'reader' }
  const read = { ...grant, mode: 'read' as const, actor: guest.actor }
  const t = authorize(guest, head, read, false, 10)
  assert.equal(t.target, 'read')
  assert.throws(() => authorize(guest, head, read, true, 11), /DENIED/)
  assert.throws(() => recheck(t, head, { ...read, closed: true }, 11), /CLOSED/)
  assert.throws(() => recheck(t, head, read, 50), /CLOSED/)
})
test('A4 • same bytes with a newer head and changed release are both stale', () => {
  assert.throws(() => recheck(change, { ...head, version: 4 }, grant, 12), /STALE_VERSION/)
  assert.throws(() => recheck(change, { ...head, release: 'other' }, grant, 12), /MISMATCH/)
  assert.throws(() => recheck(change, { ...head, revision: 10 }, grant, 12), /CONFLICT/)
  assert.equal(change.target, 'project')
  assert.equal(change.revision, 9)
})
test('A4 • copies have independent revisions and cannot become formal writes', () => {
  for (const mode of ['trial', 'history'] as const) {
    const copy = { ...grant, mode, release: 'snapshot' }
    const ticket = authorize(scope, head, copy, true, 10)
    assert.equal(ticket.target, 'copy')
    assert.equal(ticket.revision, 0)
    recheck(ticket, { ...head, revision: 10 }, copy, 14)
    assert.throws(() => recheck(ticket, head, { ...copy, revision: 1 }, 14), /CONFLICT/)
    assert.throws(() => recheck(ticket, head, grant, 14), /DENIED/)
    assert.throws(() => recheck(ticket, head, { ...copy, release: 'other' }, 14), /MISMATCH/)
  }
})
