import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { createConnection } from 'node:net'

// These checks run before importing any application. The parent never accepts an unconfined fallback.
if (process.pid !== 1) process.exit(31)
if (process.permission.has('child') || process.permission.has('fs.write')) process.exit(32)
if (
  Object.keys(process.env).some(
    (key) => !['HOME', 'PATH', 'NODE_ENV', 'GOMAXPROCS', 'UV_THREADPOOL_SIZE'].includes(key),
  )
)
  process.exit(33)
let stage = 34
try {
  // Interface names include inactive kernel devices. Inspect assigned addresses instead.
  const assigned = Object.values(networkInterfaces()).flat()
  if (assigned.some((a) => !a.internal)) process.exit(35)
  stage = 39
  const inaccessible = await new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(process.argv[2]) })
    function finish(denied) {
      socket.destroy()
      resolve(denied)
    }
    socket.setTimeout(900, () => finish(false))
    socket.once('connect', () => finish(false))
    socket.once('error', (e) =>
      finish(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ECONNREFUSED'].includes(e.code)),
    )
  })
  if (!inaccessible) process.exit(39)
  stage = 36
  const chunks = []
  for await (const data of process.stdin) chunks.push(data)
  const { api, rows, action } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  stage = 37
  const { default: handle } = await import(
    'data:text/javascript;base64,' + Buffer.from(api).toString('base64')
  )
  stage = 38
  const value = await handle(action, {
    async list() {
      return structuredClone(rows)
    },
    async add(record) {
      rows.push({ ...structuredClone(record), id: randomUUID() })
    },
    async patch(id, change) {
      const index = rows.findIndex((r) => r.id === id)
      if (index < 0) throw Error('MISSING')
      rows[index] = { ...rows[index], ...structuredClone(change), id }
    },
  })
  process.stdout.write(JSON.stringify({ rows, value }))
} catch {
  process.exit(stage)
}
