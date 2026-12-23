import { buildRequest } from '../../server/agent/context.ts'
import { Budget } from '../../server/agent/budget.ts'
import { decode, envelope, type Model, type Usage } from '../../server/agent/model.ts'
import { digest, ensure, Fault } from '../../server/agent/guard.ts'
import { parseToolCall, Toolbox } from '../../server/agent/tools.ts'

type Report = {
  responseHash?: string
  usage?: Usage
  tool?: string
  failure?: string
  billing: 'unverified'
}

/** One approved calibration per instance. The caller owns the global budget and external billing check.
 * No tool dispatch, follow-up, user content, credential lookup or automatic retry.
 */
export function calibration(model: Model, budget: Budget): () => Promise<Report> {
  let used = false
  return async () => {
    ensure(!used, 'ALREADY_ATTEMPTED')
    const { body } = buildRequest(
      model.model,
      { goal: '做一个点按加一的本地计数器。' },
      new Toolbox(true, false).state(6),
      [],
    )
    const settle = budget.reserve('calibration', Date.now())
    used = true
    const report: Report = { billing: 'unverified' }
    try {
      const signal = AbortSignal.timeout(60000)
      const raw = await model.send(body, signal)
      signal.throwIfAborted()
      const { id, data, usage } = envelope(raw, model.model)
      report.responseHash = digest(id)
      report.usage = usage
      settle(usage)
      ensure(!budget.paused, 'USAGE_LIMIT')
      const { call } = decode(data)
      parseToolCall(call, false)
      report.tool = call.name
    } catch (e) {
      settle()
      report.failure = e instanceof Fault ? e.code : 'UPSTREAM_UNKNOWN'
    }
    return report
  }
}
