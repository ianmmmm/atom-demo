import { SHELL_VERSION, type Sample } from '../shared/contracts.ts'
import type { Backup } from './storage.ts'
import { validSnapshot } from './storage.ts'
import { hosted, previewLock, sha } from './runtime.ts'
import type { RunStatus, Submission } from './runs.ts'

export type Version = {
  item: Sample
  status: RunStatus
  shell: string
  version: number
  requirements: string[]
  feedback?: string
}
export type ChangeRecord = {
  revision: number
  version: number
  goal: string
  undo: boolean
  runId: string
}
export type FeedbackTarget = { projectId: string; version: number; runId: string; hash: string }
export function feedbackTarget(p: Version): FeedbackTarget {
  return { projectId: p.item.id, version: p.version, runId: p.status.runId, hash: p.item.hash }
}
export type Project = Backup & {
  item: Sample
  submission: Submission
  status: RunStatus
  revision: number
  dataGeneration: number
  shell: string
  demo: boolean
  feedback?: string
  version: number
  sequence: number
  requirements: string[]
  feedbackHistory?: (FeedbackTarget & { text: string; edit: number })[]
  previous?: Version
  changes: ChangeRecord[]
  switchBackup?: Backup['data']
}
export type Pointer = { id: string; revision: number; hash: string; title: string }
export const pointer = (project?: Project): Pointer | null =>
  project
    ? {
        id: project.item.id,
        revision: project.revision,
        hash: project.item.hash,
        title: project.item.title,
      }
    : null
const slotPattern = /^[a-f0-9]{32}$/
export function initialVersion(task: Submission) {
  return {
    version: 1,
    sequence: 1,
    changes: [] as ChangeRecord[],
    requirements: [
      task.goal,
      ...(task.dialogue ?? []).map((e) =>
        e.reply === '已选择本地演示' ? e.message + ' ' + e.reply : e.reply,
      ),
    ],
  }
}
export function capture(p: Project): Version {
  const { item, status, version, requirements, shell, feedback } = p
  return { item, status, version, requirements, shell, feedback }
}
const conflict = '作品已在另一标签页更新。请返回首页重新打开。'

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('atom-studio', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('projects')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('本机存储暂不可用'))
  })
}

/** Update the sole local pointer and the corresponding backup in one strict transaction. */
async function transaction(
  change?: (value: Project | undefined) => Project,
  signal?: AbortSignal,
): Promise<Project | undefined> {
  const db = await open()
  try {
    return await new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const tx = db.transaction('projects', change ? 'readwrite' : 'readonly', {
        durability: 'strict',
      })
      const store = tx.objectStore('projects')
      let value: Project | undefined
      let failure: unknown
      const abort = () => {
        try {
          tx.abort()
        } catch {
          /* Already committed. */
        }
      }
      signal?.addEventListener('abort', abort, { once: true })
      const read = store.get('current')
      read.onsuccess = () => {
        try {
          value = read.result
          if (value && value.version === undefined)
            Object.assign(value, initialVersion(value.submission))
          if (
            value &&
            (value.shell !== SHELL_VERSION ||
              !slotPattern.test(value.slot) ||
              !validSnapshot(value.data) ||
              value.item.hash !== value.status.delivery?.hash ||
              value.item.id !== value.submission.runId ||
              value.status.reason !== 'delivery_requested')
          )
            throw Error('无法核对已保存作品，原记录已保留')
          if (!change) return
          const next = change(value)
          if (!hosted && value && value.slot !== next.slot)
            store.put(value.slot, 'retire:' + value.slot)
          store.put(next, 'current')
          value = next
        } catch (e) {
          failure = e
          abort()
        }
      }
      tx.oncomplete = () => {
        signal?.removeEventListener('abort', abort)
        resolve(value)
      }
      tx.onabort = () => {
        signal?.removeEventListener('abort', abort)
        reject(failure ?? tx.error ?? Error('保存已取消'))
      }
    })
  } finally {
    db.close()
  }
}

export const current = () => transaction()

/** Import the verified T1 source into a clean slot. Never copy the original browser's business data. */
export async function startT1(saved?: Project): Promise<Project> {
  const response = await fetch('/api/templates/t1', {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw Error('无法读取 T1 模板，请重新打开工作台。')
  const template: Version & { submission: Submission } = await response.json()
  const { item, status, shell, submission } = template
  if (
    shell !== SHELL_VERSION ||
    status.reason !== 'delivery_requested' ||
    status.runId !== item.id ||
    submission.runId !== item.id ||
    status.delivery?.hash !== item.hash ||
    (await sha(item.code)) !== item.hash
  )
    throw Error('T1 源码与原始交付记录不一致。')
  const project: Project = {
    ...initialVersion(submission),
    item,
    status,
    shell,
    submission,
    revision: saved?.item.id === item.id ? saved.revision + 1 : 1,
    dataGeneration: 0,
    demo: false,
    slot: crypto.randomUUID().replaceAll('-', ''),
    data: [],
  }
  await adopt(pointer(saved), project, new AbortController().signal)
  return project
}

/** Replace only the exact pointer shown at submission, never a live project in another tab. */
export async function adopt(expected: Pointer | null, next: Project, signal: AbortSignal) {
  const save = async () => {
    let retired: string | undefined
    await transaction((old) => {
      const prior = pointer(old)
      if (
        prior?.id !== expected?.id ||
        prior?.revision !== expected?.revision ||
        prior?.hash !== expected?.hash
      )
        throw Error(conflict)
      retired = old?.slot
      return next
    }, signal)
    if (retired) void retire(retired)
  }
  if (!expected) return save()
  await navigator.locks.request(previewLock(expected), { ifAvailable: true }, async (lock) => {
    if (!lock) throw Error('另一标签页正在使用原作，请先关闭再重试。')
    await save()
  })
}

/** Merge records and feedback independently, retaining changes committed by the other writer. */
export async function updateProject(
  id: string,
  delta: { backup: Backup } | { feedback: string; target: FeedbackTarget },
) {
  return (await transaction((old) => {
    if (!old || old.item.id !== id) throw Error(conflict)
    if ('feedback' in delta) {
      const { target, feedback } = delta
      const matches = (v: Version) =>
        v.version === target.version &&
        v.status.runId === target.runId &&
        v.item.hash === target.hash
      const active = matches(old)
      const prior = old.previous && matches(old.previous)
      const archived =
        target.version === 1
          ? target.runId === old.submission.runId
          : old.changes.some(
              (c) => c.version === target.version && c.runId === target.runId && !c.undo,
            )
      if (target.projectId !== id || !(active || prior || archived)) throw Error(conflict)
      const history = old.feedbackHistory ?? []
      const edit = history.filter((h) => h.runId === target.runId).length + 1
      return {
        ...old,
        feedback: active ? feedback : old.feedback,
        previous: prior && old.previous ? { ...old.previous, feedback } : old.previous,
        feedbackHistory: [...history, { ...target, text: feedback, edit }],
      }
    }
    if (delta.backup.slot !== old.slot || !validSnapshot(delta.backup.data))
      throw Error('预览数据不匹配')
    return { ...old, data: delta.backup.data, dataGeneration: old.dataGeneration + 1 }
  }))!
}

/** Only the retired origin can clear its localStorage. Keep the pending marker unless it acknowledges. */
export async function retire(slot: string) {
  if (hosted || !slotPattern.test(slot)) return
  const origin = 'https://' + slot + '.preview.localhost:' + location.port
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.sandbox.add('allow-scripts', 'allow-same-origin')
  const cleared = await new Promise<boolean>((resolve) => {
    let nonce = ''
    const finish = (ok: boolean) => {
      clearTimeout(timeout)
      window.removeEventListener('message', receive)
      frame.remove()
      resolve(ok)
    }
    const receive = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frame.contentWindow) return
      if (!nonce && e.data?.kind === 'snapshot') {
        nonce = e.data.nonce
        frame.contentWindow?.postMessage({ kind: 'retire', nonce }, origin)
      } else if (nonce && e.data?.kind === 'retired' && e.data.nonce === nonce) finish(true)
    }
    const timeout = setTimeout(() => finish(false), 3000)
    window.addEventListener('message', receive)
    frame.src = origin + '/observe'
    document.body.append(frame)
  })
  if (!cleared) return
  try {
    const db = await open()
    db.transaction('projects', 'readwrite')
      .objectStore('projects')
      .delete('retire:' + slot)
    db.close()
  } catch {
    /* Keep the pending marker on storage failure. */
  }
}

/** Reject stale results even after an undo returns to a previously active version. */
export function assertBaseline(old: Project | undefined, base: Project): asserts old is Project {
  if (
    !old ||
    old.item.id !== base.item.id ||
    old.item.hash !== base.item.hash ||
    old.revision !== base.revision ||
    old.slot !== base.slot ||
    old.dataGeneration !== base.dataGeneration
  )
    throw Error(conflict)
}

/** Commit revision, source, verified data and the one-step undo pointer together. */
export async function commitVersion(
  base: Project,
  target: Version,
  copy: Backup,
  goal: string,
  undo: boolean,
  signal: AbortSignal,
  valid: () => boolean,
): Promise<Project> {
  const next = await transaction((old) => {
    assertBaseline(old, base)
    if (
      !valid() ||
      JSON.stringify(old.data) !== JSON.stringify(copy.data) ||
      !validSnapshot(copy.data) ||
      copy.slot === old.slot ||
      !slotPattern.test(copy.slot)
    )
      throw Error(conflict)
    if (
      target.item.id !== old.item.id ||
      target.shell !== SHELL_VERSION ||
      target.status.reason !== 'delivery_requested' ||
      target.status.delivery?.hash !== target.item.hash ||
      target.item.hash === old.item.hash ||
      (undo
        ? target.version !== old.previous?.version || target.item.hash !== old.previous.item.hash
        : target.version !== old.sequence + 1 || target.status.runId === old.status.runId)
    )
      throw Error('当前稿与交付证据不一致')
    const revision = old.revision + 1
    const record = { revision, version: target.version, goal, undo, runId: target.status.runId }
    return {
      ...old,
      ...target,
      ...copy,
      revision,
      feedback: undo ? old.previous?.feedback : target.feedback,
      sequence: undo ? old.sequence : target.version,
      previous: undo ? undefined : capture(old),
      switchBackup: old.data,
      changes: [...old.changes, record],
    }
  }, signal)
  if (!next) throw Error(conflict)
  return next
}
