import { inputBudget, maxOutput } from './context.ts'
import { ensure } from './guard.ts'
import type { Usage } from './model.ts'

export interface Limits {
  total: number
  day: number
  tokens: number
  /** Local trials can observe provider-specific per-turn usage. Aggregate and call caps still apply. */
  observeTurnUsage?: boolean
}
const reserve = inputBudget + maxOutput
/** One explicit allowance per process. A fresh gateway starts disabled unless the operator grants a new allowance. */
export class Budget {
  private issued = 0
  private dates = new Map<string, number>()
  private sessions = new Map<string, number[]>()
  private tokens = 0
  private blocked = false
  constructor(private readonly limits: Limits | 'user-controlled') {
    if (limits === 'user-controlled') return
    ensure(
      [limits.total, limits.day, limits.tokens].every((x) => Number.isSafeInteger(x) && x > 0),
      'LIMITS',
    )
  }
  get paused() {
    return this.blocked
  }
  /** Report the tightest remaining call allowance before assembly and again at reservation. */
  remaining(owner: string, now: number, reviewedBuild = false) {
    // The personal workspace authorizes each submission. Run and Task limits still apply.
    if (this.limits === 'user-controlled') return reviewedBuild ? 8 : 6
    if (this.blocked) return 0
    const day = this.dates.get(new Date(now).toISOString().slice(0, 10)) ?? 0
    const recent = (this.sessions.get(owner) ?? []).filter((t) => t > now - 600000).length
    return Math.max(
      0,
      Math.min(
        12 - recent,
        this.limits.total - this.issued,
        this.limits.day - day,
        Math.floor((this.limits.tokens - this.tokens) / reserve),
      ),
    )
  }
  /** Reserve before dispatch. A missing receipt keeps the reservation and closes further spending. */
  reserve(owner: string, now: number) {
    const limits = this.limits
    if (limits === 'user-controlled')
      return (_usage?: Usage) => {
        /* Usage remains in the Run receipt. */
      }
    const date = new Date(now).toISOString().slice(0, 10)
    for (const [who, times] of this.sessions)
      if (times.at(-1)! <= now - 600000) this.sessions.delete(who)
    const recent = (this.sessions.get(owner) ?? []).filter((t) => t > now - 600000)
    const day = this.dates.get(date) ?? 0
    ensure(this.remaining(owner, now) > 0, 'BUDGET')
    this.tokens += reserve
    this.issued++
    this.dates.set(date, day + 1)
    this.sessions.set(owner, [...recent, now])
    let settled = false
    return (usage?: Usage) => {
      if (settled) return
      settled = true
      if (!usage) {
        this.blocked = true
        return
      }
      this.tokens += usage.total - reserve
      const overTurn = usage.input > inputBudget || usage.output > maxOutput
      if ((overTurn && limits.observeTurnUsage !== true) || this.tokens > limits.tokens)
        this.blocked = true
    }
  }
}
