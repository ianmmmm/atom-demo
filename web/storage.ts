import type { Snapshot } from '../shared/contracts.ts'

export type Backup = { slot: string; data: Snapshot }

/** Open the local backup store. No source, session credential or server identity is persisted. */
function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('atom-archive', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('backups')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Database busy'))
  })
}

/** Resolve after commit only. Call under the exclusive per-archive lock. */
export async function backup(key: string, write?: Backup): Promise<Backup | undefined> {
  const db = await connect()
  try {
    return await new Promise<Backup | undefined>((resolve, reject) => {
      const tx = db.transaction('backups', write ? 'readwrite' : 'readonly', { durability: 'strict' })
      const store = tx.objectStore('backups')
      const read = store.get(key)
      if (write) store.put(write, key)
      tx.oncomplete = () => resolve(write ?? read.result)
      tx.onabort = () => reject(tx.error ?? new Error('Database unavailable'))
    })
  } finally {
    db.close()
  }
}

/** Treat the maintenance frame as an untrusted source of bounded string pairs. */
export function validSnapshot(data: unknown): data is Snapshot {
  return (
    Array.isArray(data) &&
    data.length <= 64 &&
    data.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every((item) => typeof item === 'string' && item.length <= 65536),
    ) &&
    new Set(data.map((pair) => pair[0])).size === data.length &&
    new TextEncoder().encode(JSON.stringify(data)).length <= 65536
  )
}
