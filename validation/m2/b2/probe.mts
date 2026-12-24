import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

type Finding = 'ok' | 'unavailable' | 'denied' | 'timeout' | 'failed' | 'readonly' | 'not_delegated'
const root = '/sys/fs/cgroup'
const text = (path: string): string => readFileSync(path, 'utf8').trim()
const clean = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', HOME: '/tmp' }
const node = process.execPath

/** Only return bounded error categories. Never publish paths, host IDs or raw process output. */
function status(error: unknown): Finding {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'ETIMEDOUT':
      return 'timeout'
    case 'ENOENT':
      return 'unavailable'
    case 'EPERM':
    case 'EACCES':
      return 'denied'
    case 'EROFS':
      return 'readonly'
    default:
      return 'failed'
  }
}

/** Only fixed child commands, no shell and no inherited service environment. */
function check(command: string, args: string[], expected = 'OK'): Finding {
  const out = spawnSync(command, args, {
    env: clean,
    encoding: 'utf8',
    timeout: 3500,
    killSignal: 'SIGKILL',
    maxBuffer: 8192,
  })
  if (out.error) return status(out.error)
  if (out.status === 0 && out.stdout.trim() === expected) return 'ok'
  if (/Operation not permitted|Permission denied/.test(out.stderr)) return 'denied'
  return 'failed'
}
const user = ['--user', '--map-root-user']
const testNode = (source: string) => [node, '-e', source]

/** Test a private PID 1, loopback-only interfaces and a mount visible only in this namespace. */
function names(dir: string) {
  const marker = join(dir, 'parent')
  writeFileSync(marker, 'parent', { flag: 'wx' })
  const isolated = check('/usr/bin/unshare', [
    ...user,
    '--mount',
    '--propagation',
    'private',
    '--pid',
    '--fork',
    '--kill-child',
    '--net',
    '--ipc',
    ...testNode(`
      const fs=require('node:fs'), cp=require('node:child_process')
      const dir=process.argv[1]
      if(process.pid!==1) process.exit(1)
      const interfaces=fs.readFileSync('/proc/net/dev','utf8').split('\\n').slice(2).filter(s=>s.trim()).map(s=>s.split(':')[0].trim())
      if(interfaces.length!==1 || interfaces[0]!=='lo') process.exit(2)
      if(cp.spawnSync('/usr/bin/mount',['-t','tmpfs','-o','size=1m,nodev,nosuid,noexec','tmpfs',dir]).status!==0) process.exit(3)
      if(fs.existsSync(dir+'/parent')) process.exit(4)
      fs.writeFileSync(dir+'/child','child',{flag:'wx'})
      console.log('OK')
    `),
    dir,
  ])
  return {
    user: check('/usr/bin/unshare', [...user, '/usr/bin/printf', 'OK']),
    mount: check('/usr/bin/unshare', [
      ...user,
      '--mount',
      '--propagation',
      'private',
      '/usr/bin/printf',
      'OK',
    ]),
    pid: check('/usr/bin/unshare', [
      ...user,
      '--pid',
      '--fork',
      '--kill-child',
      ...testNode("if(process.pid===1)console.log('OK')"),
    ]),
    network: check('/usr/bin/unshare', [...user, '--net', '/usr/bin/printf', 'OK']),
    combined: isolated,
    parentIntact: text(marker) === 'parent' && !readChildMarker(dir),
  }
}
function readChildMarker(dir: string): boolean {
  try {
    text(join(dir, 'child'))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}

/** Only try an empty child under this service's own cgroup v2 root. Never alter the parent. */
function controls() {
  const group = join(root, 'atom-b2-' + randomUUID())
  const result: { scope: Finding; cpu: Finding; memory: Finding; pids: Finding; cleanup: boolean } =
    {
      scope: 'unavailable',
      cpu: 'unavailable',
      memory: 'unavailable',
      pids: 'unavailable',
      cleanup: true,
    }
  let made = false
  try {
    const mount = text('/proc/self/mountinfo')
      .split('\n')
      .find((s) => s.split(' ')[4] === root && s.includes(' - cgroup2 '))
    if (!mount) return result
    if (mount.split(' ')[5]!.split(',').includes('ro')) {
      result.scope = 'readonly'
      return result
    }
    if (text('/proc/self/cgroup') !== '0::/') {
      result.scope = 'not_delegated'
      return result
    }
    mkdirSync(group, { mode: 0o700 })
    made = true
    result.scope = 'ok'
    for (const [key, value] of [
      ['cpu', '50000 100000'],
      ['memory', '268435456'],
      ['pids', '64'],
    ] as const) {
      try {
        const path = join(group, key + '.max')
        writeFileSync(path, value, { flag: 'r+' })
        result[key] = text(path) === value ? 'ok' : 'failed'
      } catch (e) {
        result[key] = status(e)
      }
    }
  } catch (e) {
    result.scope = status(e)
  } finally {
    if (made)
      try {
        rmdirSync(group)
      } catch {
        result.cleanup = false
      }
  }
  return result
}

/** Run once in the dedicated non-root Linux service. Even a successful probe cannot grant execution. */
export function probe() {
  if (process.platform !== 'linux' || !process.getuid?.()) throw new Error('UNSUITABLE_HOST')
  const dir = mkdtempSync('/tmp/b2-')
  let namespaces
  try {
    namespaces = names(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const resources = controls()
  const childEnvironment = check(node, [
    '-e',
    "if(Object.keys(process.env).sort().join() === 'HOME,LANG,PATH') console.log('OK')",
  ])
  const blocked =
    !namespaces.parentIntact ||
    !resources.cleanup ||
    [
      namespaces.user,
      namespaces.mount,
      namespaces.pid,
      namespaces.network,
      namespaces.combined,
      resources.scope,
      resources.cpu,
      resources.memory,
      resources.pids,
      childEnvironment,
    ].some((v) => v !== 'ok')
  return {
    namespaces,
    resources,
    childEnvironment,
    decision: blocked ? 'blocked' : 'needs_isolation_tests',
    executionEnabled: false,
  }
}
