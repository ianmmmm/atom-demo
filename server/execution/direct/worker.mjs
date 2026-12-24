import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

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
  const interfaces = readFileSync('/proc/net/dev', 'utf8')
    .split('\n')
    .slice(2)
    .filter((l) => l.trim())
    .map((l) => l.split(':')[0].trim())
  if (interfaces.length !== 1 || interfaces[0] !== 'lo') process.exit(35)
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
