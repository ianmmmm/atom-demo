import { test } from 'node:test'
import assert from 'node:assert/strict'
import { account, eligible, score, type Receipt } from '../validation/m1/score.ts'

test('EV-T1 • fixed denominator, one continuation, one linked retry, duplicate receipt', () => {
  const trials = ['A', 'B', 'C', 'D', 'E'].map((task) => ({
    task,
    first: task + '1',
    continuation: task === 'C' ? 'C2' : undefined,
    retry: task === 'D' ? 'D2' : undefined,
  }))
  const rows: Receipt[] = [
    { task: 'A', id: 'A1', outcome: 'pass' },
    { task: 'B', id: 'B1', outcome: 'pass', repair: 'diagnosed-and-rechecked' },
    { task: 'C', id: 'C1', outcome: 'clarify' },
    { task: 'C', id: 'C2', outcome: 'pass' },
    { task: 'D', id: 'D1', outcome: 'failed' },
    { task: 'retry', id: 'D2', retryOf: 'D', outcome: 'pass' },
    { task: 'E', id: 'E1', outcome: 'unknown' },
  ]
  const actual = score(trials, [...rows, rows[1]!])
  assert.deepEqual(actual, {
    registered: 5,
    executed: 5,
    first: 2,
    task: 3,
    retry: 4,
    unknown: 1,
    manual: 0,
    manualPassed: 0,
    shell: 0,
    repaired: 1,
    cancelled: 0,
  })
  assert.equal(score(trials, rows.slice(0, 1)).executed, 1)
  assert.throws(() => score(trials, [...rows, { ...rows[0]!, outcome: 'failed' }]), /Conflicting/)
  assert.throws(
    () =>
      score(
        trials,
        rows.map((r) => (r.id === 'D2' ? { ...r, retryOf: 'X' } : r)),
      ),
    /Unlinked/,
  )
})

test('EV-T3 • sent timeout, duplicate usage, absent bills and zero successes', () => {
  const sent = { id: 'known', state: 'sent', tokens: 20, paid: 4 } as const
  const result = account(
    [
      sent,
      sent,
      { id: 'timeout', state: 'sent' },
      { id: 'pending', state: 'uncertain' },
      { id: 'held', state: 'reserved' },
    ],
    1,
  )
  assert.deepEqual(result, {
    reserved: 4,
    sent: 2,
    uncertain: 1,
    knownTokens: 20,
    missingUsage: 1,
    missingBills: 1,
    perSuccess: null,
  })
  assert.equal(account([sent], 0).perSuccess, null)
  assert.equal(account([sent, sent], 1).perSuccess, 4)
  assert.equal(account([{ id: 'missing', state: 'sent' }], 0).knownTokens, null)
})

test('EV-T5 • only a locator failure can be reviewed under identical conditions', () => {
  const manual = {
    original: 'artifact+shell+steps',
    replayed: 'artifact+shell+steps',
    reviewer: 'fixture',
    evidence: 'record',
    passed: true,
  }
  const trials = ['A', 'B', 'C'].map((task) => ({ task, first: task }))
  const rows: Receipt[] = [
    { task: 'A', id: 'A', outcome: 'failed', manual },
    { task: 'B', id: 'B', outcome: 'locator', manual },
    { task: 'C', id: 'C', outcome: 'failed', shellRetestPassed: true },
  ]
  const r = score(trials, rows)
  assert.deepEqual(
    [r.first, r.manual, r.manualPassed, r.registered, r.shell, r.repaired],
    [1, 1, 1, 3, 1, 0],
  )
  manual.replayed = 'other'
  assert.equal(score(trials, rows).unknown, 1)
  assert.equal(score(trials, rows).first, 0)
})

test('EV-T6 • P0 minimum per cohort, aggregate threshold, mandatory checks and blockers', () => {
  assert.equal(eligible([10, 9, 6], 30, true, false), false)
  assert.equal(eligible([7, 7, 10], 30, true, false), true)
  assert.equal(eligible([8, 8, 8], 30, true, true), false)
  assert.equal(eligible([7, 7, 9], 30, true, false), false)
  assert.equal(eligible([8, 8, 8], 29, true, false), false)
  assert.equal(eligible([8, 8, 8], 30, false, false), false)
})
