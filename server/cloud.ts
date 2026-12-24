import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { ensure } from './agent/guard.ts'
import { responsesModel } from './agent/model.ts'
import type { AgentConfig } from './agent/service.ts'

/** Build the explicitly requested local trial. Never source the env file into the browser process. */
export function cloudTrial(): AgentConfig {
  const config = hostedAgent(
    parseEnv(readFileSync(new URL('../.env.local', import.meta.url), 'utf8')),
  )
  ensure(config, 'CONFIG')
  return { ...config, browserKey: randomBytes(32).toString('hex') }
}

/** Read server runtime variables only. Without credentials T1 can still run locally in the page. */
export function hostedAgent(
  env: NodeJS.ProcessEnv,
  transport?: typeof fetch,
): AgentConfig | undefined {
  const { API_URL: endpoint, MODEL: model, CD_API_KEY: key } = env
  if (!endpoint && !model && !key) return undefined
  ensure(endpoint && key && model && !model.includes(key), 'CONFIG')
  return {
    interactive: true,
    model: responsesModel({ endpoint, key, model }, transport),
    limits: 'user-controlled',
    context: { budget: 65536 },
  }
}
