import { ensure, Fault } from '../server/agent/guard.ts'
import type { Candidate } from '../server/execution/candidate.ts'
import { compatible, contract, extend } from '../server/execution/collection.ts'
import { bundleFrontend } from './frontend.ts'
import { checkManaged, managed, verifyManaged } from './managed.ts'

/** Validate data semantics, run synthetic examples and bundle only the client. No approval record is created. */
export async function buildManaged(
  source: Candidate,
  base: Candidate | undefined,
  registry: unknown,
  signal: AbortSignal,
) {
  ensure(managed(source), 'TARGET')
  try {
    ensure(!base || managed(base), 'KEEP_CUSTOM_API')
    ensure(
      source.files.filter((f) => f.path.startsWith('server/')).length === 1,
      'MANAGED_SERVER_FILES',
    )
    const spec = contract(source)
    if (base) compatible(contract(base), spec)
    extend(registry, spec)
    verifyManaged(spec)
    await checkManaged(spec, signal)
  } catch (error) {
    if (!(error instanceof Fault) || error.http >= 500 || signal.aborted) throw error
    return {
      ok: false as const,
      diagnostic: error.code.startsWith('EXAMPLE_') ? error.code : 'SCHEMA_' + error.code,
    }
  }
  try {
    return { ok: true as const, bundle: await bundleFrontend(source, signal, true) }
  } catch (error) {
    if (signal.aborted || !(error instanceof Fault) || error.code !== 'BUILD_FAILED') throw error
    return {
      ok: false as const,
      diagnostic: 'BROWSER_BUILD_FAILED: verify entry, exports, CSS and relative imports.',
    }
  }
}
