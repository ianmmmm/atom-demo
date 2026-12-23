type DebugState = {
  enabled: boolean
  runId?: string
  revision?: number
  ended?: boolean
  detail?: string
}
let state: DebugState = { enabled: false }
const listeners = new Set<() => void>()
export const debugSnapshot = () => state
export function subscribeDebug(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function setDebug(next: DebugState) {
  state = next
  for (const listener of listeners) listener()
}

/** Erase server-side data without issuing model requests or changing the run. */
export async function clearTrace(id: string) {
  const session = await fetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(4500),
  })
  if (!session.ok) throw Error('会话不可用')
  const res = await fetch('/api/runs/' + encodeURIComponent(id) + '/debug/clear', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-atom-csrf': (await session.json()).csrf },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(4500),
  })
  if (!res.ok && res.status !== 404) throw Error('清除失败')
}
