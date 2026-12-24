import { hostedAgent } from '../server/cloud.ts'
import { ensure } from '../server/agent/guard.ts'
import type { AgentConfig } from '../server/agent/service.ts'

/** Resolve the server's mode once at startup. Tests can replace only the HTTP transport. */
export async function projectGeneration(
  env: NodeJS.ProcessEnv,
  transport?: typeof fetch,
): Promise<AgentConfig | undefined> {
  if (env.B1_GENERATION === 'sample')
    return (await import('./sample.ts')).sampleConfig(env.B2_PREVIEW === 'reviewed')
  if (env.B1_GENERATION !== 'enabled') return undefined
  const config = hostedAgent(env, transport)
  ensure(config, 'CONFIG')
  return config
}
