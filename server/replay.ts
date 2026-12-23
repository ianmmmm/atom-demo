import { initialSample, sampleEdit, sourceOf } from '../shared/edits.ts'
import { randomUUID } from 'node:crypto'
import { archives } from './archives.ts'
import { exampleFor } from '../shared/replay.ts'
import type { AgentConfig } from './agent/service.ts'

/** Simulate tool choices for the offline catalog. No provider client, environment access or inference. */
export async function replay(): Promise<AgentConfig> {
  const catalog = await archives(true)
  const model = 'archive-replay'
  return {
    mode: 'replay',
    limits: { total: 1000, day: 1000, tokens: 10_000_000 },
    model: {
      model,
      async send(body, signal) {
        signal.throwIfAborted()
        const input = JSON.parse(body).input
        const { ref, finishOnly, startupPassed, canClarify } = JSON.parse(input[0].content)
        const { goal, clarification, demo, base } = JSON.parse(input[1].content)
        const target = clarification?.answer ?? goal
        const selected = demo ? 'todo3' : exampleFor(target)?.id
        const item = catalog.find((x) => x.id === selected)
        const code = base
          ? catalog.some((x) => x.code === sourceOf(base.code))
            ? sampleEdit(base.code, target)
            : undefined
          : item
            ? initialSample(item.code)
            : undefined
        const call = (name: string, args: object) =>
          JSON.stringify({
            model,
            id: randomUUID(),
            status: 'completed',
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            output: [
              {
                type: 'function_call',
                call_id: randomUUID(),
                status: 'completed',
                name,
                arguments: JSON.stringify(args),
              },
            ],
          })
        const finish = (outcome: string, reason: string | null, message: string | null) =>
          call('finish', { outcome, reason, message, ref: outcome === 'ready' ? ref : null })
        if (startupPassed) return finish('ready', null, null)
        if (finishOnly) return finish('stopped', 'budget', null)
        if (base && !code && canClarify)
          return finish('clarify', 'missing_behavior', '离线模式仅支持下方的修改示例。想要哪一项？')
        if (base && !code)
          return finish('unsupported', 'unclear', '离线模式仅支持所列的修改示例。当前版本保持不变。')
        if (!code) {
          if (/报名|收款|共享|多人/.test(target))
            return finish(
              'unsupported',
              'shared_service',
              '离线样本无法连接外部服务。可用表单待办演示本机登记，不会提交报名、收款或共享数据。',
            )
          if (canClarify)
            return finish(
              'clarify',
              'missing_behavior',
              `离线工作台提供${catalog.map((x) => x.title).join('、')}。你想试用哪一个？请输入样本名称。`,
            )
          return finish('unsupported', 'unclear', '暂时没有对应的离线样本。请返回首页选择一个样本。')
        }
        if (!ref) return call('write_candidate', { base: null, code })
        if (input.some((v: { name?: string }) => v.name === 'check_candidate'))
          return finish('stopped', 'cannot_repair', null)
        return call('check_candidate', { ref, mode: 'startup' })
      },
    },
  }
}
