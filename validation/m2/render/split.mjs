import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

const boot = randomUUID()

/**
 * Split integer cents without losing the remainder.
 * @param {URLSearchParams} query Exactly one totalCents and one people field.
 * @returns {{eachCents:number,extraPeople:number}|null} First extraPeople pay one more cent.
 */
export function split(query) {
  const total = query.get('totalCents') ?? ''
  const count = query.get('people') ?? ''
  if (query.size !== 2 || !/^[1-9]\d{0,8}$/.test(total) || !/^[1-9]\d{0,3}$/.test(count)) {
    return null
  }
  const people = Number(count)
  const cents = Number(total)
  return { eachCents: Math.floor(cents / people), extraPeople: cents % people }
}

/** Start only as a forked, fixed application. Never evaluate request payloads. */
function serve() {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method !== 'GET' || !req.url?.startsWith('/split?')) {
      res.writeHead(404).end('{}')
      return
    }
    const result = split(new URLSearchParams(req.url.slice('/split?'.length)))
    res.writeHead(result ? 200 : 400).end(JSON.stringify(result
      ? { boot, ...result }
      : { error: 'INVALID_SPLIT' }))
  })
  server.once('error', () => process.exit(1))
  process.once('disconnect', () => process.exit(0))
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    if (!address || typeof address === 'string') process.exit(1)
    process.send?.({ port: address.port, boot })
  })
}

if (process.send) serve()
