export type Mode = 'current' | 'read' | 'history' | 'trial'
export type Head = Readonly<{
  project: string
  owner: string
  version: number
  revision: number
  release: string
}>
export type Grant = Readonly<{
  id: string
  project: string
  actor: string
  mode: Mode
  version: number
  release: string
  revision: number
  expires: number
  closed: boolean
}>
export type Scope = Readonly<{ actor: string; project: string; session: string }>
type Reason = 'DENIED' | 'CLOSED' | 'STALE_VERSION' | 'CONFLICT' | 'MISMATCH'
export class PreviewError extends Error {
  constructor(reason: Reason) {
    super(reason)
  }
}
export type Ticket = Readonly<
  Scope & {
    target: 'project' | 'copy' | 'read'
    mode: Mode
    version: number
    revision: number
    release: string
  }
>

/** Resolve a trusted session against the current head. The client never selects its write target. */
export function authorize(
  scope: Scope,
  head: Head,
  grant: Grant,
  write: boolean,
  now: number,
): Ticket {
  if (
    !scope.actor ||
    grant.actor !== scope.actor ||
    grant.id !== scope.session ||
    scope.project !== head.project ||
    grant.project !== head.project
  )
    throw new PreviewError('DENIED')
  if (
    grant.closed ||
    !Number.isFinite(now) ||
    !Number.isFinite(grant.expires) ||
    grant.expires <= now
  )
    throw new PreviewError('CLOSED')
  if (grant.version !== head.version) throw new PreviewError('STALE_VERSION')
  const copy = grant.mode === 'history' || grant.mode === 'trial'
  if (!copy && grant.mode !== 'read' && grant.mode !== 'current') throw new PreviewError('DENIED')
  if (grant.mode !== 'read' && scope.actor !== head.owner) throw new PreviewError('DENIED')
  if (write && grant.mode === 'read') throw new PreviewError('DENIED')
  if (!copy && head.release !== grant.release) throw new PreviewError('MISMATCH')
  return Object.freeze({
    ...scope,
    version: head.version,
    release: grant.release,
    mode: grant.mode,
    revision: copy ? grant.revision : head.revision,
    target: write ? (copy ? 'copy' : 'project') : 'read',
  })
}

/** Revalidate inside the commit transaction. A restored head may have identical bytes but a new version. */
export function recheck(ticket: Ticket, head: Head, grant: Grant, now: number): void {
  const current = authorize(ticket, head, grant, ticket.target !== 'read', now)
  if (current.mode !== ticket.mode || current.target !== ticket.target)
    throw new PreviewError('DENIED')
  if (current.version !== ticket.version) throw new PreviewError('STALE_VERSION')
  if (current.release !== ticket.release) throw new PreviewError('MISMATCH')
  if (current.revision !== ticket.revision) throw new PreviewError('CONFLICT')
}
