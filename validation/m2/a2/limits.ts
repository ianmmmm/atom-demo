import { readFileSync, readdirSync } from 'node:fs'

/** Return unavailable when cgroup counters are hidden, never substitute process heap size. */
function counter(name: string): number | null {
  try {
    const value = Number(readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim())
    return Number.isSafeInteger(value) ? value : null
  } catch {
    return null
  }
}
export const memory = () => counter('memory.current')
export const limits = () => ({ bytes: counter('memory.max'), peakBytes: counter('memory.peak') })

/** Count active child processes in this dedicated container, excluding the supervisor. */
export function workers(): number {
  let n = 0
  for (const id of readdirSync('/proc')) {
    if (!/^\d+$/.test(id) || Number(id) === process.pid || id === '1') continue
    try {
      const status = readFileSync('/proc/' + id + '/status', 'utf8')
      if (
        /^Name:\s+(node|esbuild|chrome[a-z_-]*|headless[a-z_-]*|chromium)/im.test(status) &&
        !/^State:\s+Z/m.test(status)
      )
        n++
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  return n
}
