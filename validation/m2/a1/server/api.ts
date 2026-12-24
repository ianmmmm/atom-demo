import type { Store } from '@atom/server'
import type { Action, Task } from '../shared/tasks.ts'

/** Apply one typed request to the platform-provided transaction over synthetic tasks. */
export default async function api(action: Action, store: Store<Task>): Promise<Task[]> {
  if (action.type === 'add') {
    const title = action.title.trim()
    if (!title || title.length > 100) throw new Error('INVALID_TITLE')
    await store.add({ title, done: false })
  } else if (action.type === 'toggle') {
    const task = (await store.list()).find((row) => row.id === action.id)
    if (!task) throw new Error('NOT_FOUND')
    await store.patch(task.id, { done: !task.done })
  } else if (action.type !== 'list') throw new Error('INVALID_ACTION')
  return store.list()
}
