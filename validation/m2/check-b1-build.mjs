import assert from 'node:assert/strict'
import { ProjectDraft } from '../../build/server/agent/drafts.js'
import { profiles } from '../../build/server/agent/profiles.js'
import { Run } from '../../build/server/agent/runtime.js'
import ts from 'typescript'

assert.equal(ts.version, '5.9.3')
assert.equal(typeof Run, 'function')
// Exercise the emitted parser worker, reading only text. No generated module is loaded.
for (const [profile, spec] of Object.entries(profiles)) {
  const draft = await ProjectDraft.open('smoke', undefined, undefined, profile)
  const changes = [
    { op: 'put', path: spec.entry, source: 'export default function App(){ return null }' },
  ]
  if (profile === 'atom-react-node-v1') {
    changes.push({
      op: 'put',
      path: 'server/api.ts',
      source: 'export default async function api(){ return [] }',
    })
  }
  const { ref } = await draft.write({ baseRef: null, changes })
  assert.ok(draft.check(ref).ok)
  assert.equal(draft.finish(ref).profile, profile)
}
console.log('B1: compiled parser passed for all three profiles')
