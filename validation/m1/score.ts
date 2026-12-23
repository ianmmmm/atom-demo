import { isDeepStrictEqual } from 'node:util'

/** Offline audit only. A receipt represents one immutable observation, never a new trial. */
export type Receipt = {
  id: string
  task: string
  retryOf?: string
  outcome: 'pass' | 'failed' | 'unknown' | 'locator' | 'clarify' | 'cancelled'
  repair?: 'diagnosed-and-rechecked' | 'injected' | 'rewrite'
  manual?: { original: string; replayed: string; reviewer: string; evidence: string; passed: boolean }
  shellRetestPassed?: boolean
}
type Trial = { task: string; first: string; continuation?: string; retry?: string }
type Charge = { id: string; state: 'sent' | 'reserved' | 'uncertain'; tokens?: number; paid?: number }

function unique<T extends { id: string }>(rows: readonly T[]) {
  const result = new Map<string, T>()
  for (const row of rows) {
    const prior = result.get(row.id)
    if (prior && !isDeepStrictEqual(row, prior)) throw Error('Conflicting receipt')
    result.set(row.id, row)
  }
  return result
}

/** Count each preregistered goal once. Original and replayed identify artifact, environment and steps. */
export function score(trials: readonly Trial[], rows: readonly Receipt[]) {
  const receipts = unique(rows)
  const used = new Set<string>()
  const tasks = new Set(trials.map((t) => t.task))
  if (tasks.size !== trials.length) throw Error('Duplicate trial')
  const totals = {
    registered: trials.length,
    executed: 0,
    first: 0,
    task: 0,
    retry: 0,
    unknown: 0,
    cancelled: 0,
    manual: 0,
    manualPassed: 0,
    shell: 0,
    repaired: 0,
  }
  function take(id: string) {
    if (used.has(id)) throw Error('Duplicate run')
    used.add(id)
    return receipts.get(id)
  }
  for (const trial of trials) {
    const first = take(trial.first)
    if (!first) continue
    if (first.task !== trial.task || first.retryOf) throw Error('Wrong first run')
    totals.executed++
    let reviewed = false
    let manuallyPassed = false
    let repaired = false
    function passes(r: Receipt) {
      const m = r.manual
      if (
        r.outcome === 'locator' &&
        m &&
        m.original &&
        m.original === m.replayed &&
        m.reviewer.trim() &&
        m.evidence.trim()
      ) {
        reviewed = true
        if (m.passed) manuallyPassed = true
        return m.passed
      }
      if (r.outcome !== 'pass') return false
      if (r.repair === 'diagnosed-and-rechecked') repaired = true
      return true
    }
    let success = passes(first)
    if (success) totals.first++
    if (first.outcome === 'unknown' || (first.outcome === 'locator' && !reviewed)) totals.unknown++
    if (first.outcome === 'cancelled') totals.cancelled++
    if (first.shellRetestPassed) totals.shell++
    if (trial.continuation) {
      const next = take(trial.continuation)
      if (first.outcome !== 'clarify' || (next && (next.task !== trial.task || next.retryOf)))
        throw Error('Unlinked continuation')
      if (next) success = passes(next)
    }
    if (success) totals.task++
    if (trial.retry) {
      const next = take(trial.retry)
      if (next) {
        if (tasks.has(next.task) || next.retryOf !== trial.task) throw Error('Unlinked retry')
        tasks.add(next.task)
        success = success || passes(next)
      }
    }
    if (success) totals.retry++
    if (reviewed) totals.manual++
    if (manuallyPassed) totals.manualPassed++
    if (repaired) totals.repaired++
  }
  return totals
}

/** Sum unique requests in one billing scope and currency. Missing usage is never inferred. */
export function account(rows: readonly Charge[], successes: number) {
  const all = [...unique(rows).values()]
  const sent = all.filter((r) => r.state === 'sent')
  const uncertain = all.filter((r) => r.state === 'uncertain').length
  const known = sent.flatMap((r) => (r.tokens === undefined ? [] : [r.tokens]))
  const paid = sent.flatMap((r) => (r.paid === undefined ? [] : [r.paid]))
  if ([...known, ...paid].some((n) => !Number.isFinite(n) || n < 0)) throw Error('Invalid charge')
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
  return {
    reserved: all.length,
    sent: sent.length,
    uncertain,
    knownTokens: known.length ? sum(known) : null,
    missingUsage: sent.length - known.length,
    missingBills: sent.length - paid.length,
    perSuccess:
      successes > 0 && sent.length > 0 && !uncertain && paid.length === sent.length
        ? sum(paid) / successes
        : null,
  }
}

/** Check the P0 gate for three complete cohorts, independently of M1. */
export function eligible(
  counts: readonly number[],
  executed: number,
  mandatoryPassed: boolean,
  blocked: boolean,
) {
  return (
    mandatoryPassed &&
    !blocked &&
    executed === 30 &&
    counts.length === 3 &&
    counts.every((n) => Number.isInteger(n) && n >= 7 && n <= 10) &&
    counts.reduce((a, b) => a + b, 0) >= 24
  )
}
