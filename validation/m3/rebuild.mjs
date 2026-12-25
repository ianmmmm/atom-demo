import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

/** Test the local production image only, with no credentials or host mounts. */
const probe = `
import { checkFrontend } from './projects/frontend.js'
import { digest } from './server/agent/guard.js'
import assert from 'node:assert/strict'
import {networkInterfaces} from 'node:os'
import {once} from 'node:events'

async function compile(label,lock){
  const files=[{path:'client/main.js',source:'import {clsx} from "clsx"; document.body.className=clsx("demo",'+JSON.stringify(label)+')'}]
  const inputHash=digest(JSON.stringify(['static-js-v1',files]))
  return checkFrontend({files,inputHash},new AbortController().signal,false,lock)
}

const first=await compile('before')
assert.ok(first.lock)
console.log('ready')
await once(process.stdin,'data')
process.stdin.pause()
assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
const second=await compile('after',first.lock)
assert.deepEqual(second.lock.entries,first.lock.entries)
assert.notEqual(second.lock.buildHash,first.lock.buildHash)
assert.match(second.bundle.js,/after/)
console.log(JSON.stringify({offlineRebuild:true,resolved:second.resolved}))
`
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', timeout: 20000 }).trim()
const id = docker(
  'create',
  '--pull=never',
  '--interactive',
  '--read-only',
  '--memory=512m',
  '--memory-swap=512m',
  '--cpus=0.1',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--network=bridge',
  'atom-m307:local-smoke',
  'node',
  '--input-type=module',
  '-e',
  probe,
)
assert.match(id, /^[a-f0-9]{64}$/)
try {
  const child = spawn('docker', ['start', '-ai', id], {
    timeout: 140000,
    killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let result
  for await (const line of lines) {
    if (line === 'ready') {
      docker('network', 'disconnect', 'bridge', id)
      child.stdin.end('go\n')
    } else result = JSON.parse(line)
  }
  assert.equal((await done)[0], 0)
  assert.equal(result?.offlineRebuild, true)
  console.log(result)
} finally {
  docker('rm', '-f', id)
}
