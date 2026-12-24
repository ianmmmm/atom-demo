import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const read = (name) => readFileSync(name, 'utf8')
const digest = (text) => createHash('sha256').update(text).digest('hex')
const m = JSON.parse(read('validation/m2/a3/manifest.json'))
const source = [
  'client/App.tsx',
  'client/Row.tsx',
  'client/app.css',
  'server/api.ts',
  'shared/tasks.ts',
].map((path) => ({ path, source: read('validation/m2/a1/' + path) }))
const client = [read('job/frontend/client.js'), read('job/frontend/style.css')]
const server = read('job/backend/api.mjs')
assert.equal(process.version, m.node)
assert.equal(digest(read('package-lock.json')), m.lock)
assert.equal(digest(JSON.stringify([m.template, source])), m.source)
assert.equal(digest(JSON.stringify(client)), m.client)
assert.equal(digest(server), m.server)
writeFileSync('release.json', JSON.stringify({ source, client, server, build: randomUUID() }))
console.info('Verified frontend and backend against the A2 browser receipt')
