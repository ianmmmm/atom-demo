import type { Action, Task } from './protocol.ts'
type Job = { code: string; items: Task[]; action: Action; addedId: string }
/** One verified backend call over an ephemeral snapshot. No database credentials or selectors. */
process.once('message', async ({ code, items, action, addedId }: Job) => {
  try {
    const { default: api } = await import(
      'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
    )
    const result: Task[] = await api(action, {
      async list() {
        return structuredClone(items)
      },
      async add(row: Omit<Task, 'id'>) {
        items.push({ ...row, id: addedId })
      },
      async patch(id: string, changes: Partial<Omit<Task, 'id'>>) {
        const row = items.find((x) => x.id === id)
        if (!row) throw Error('MISSING')
        Object.assign(row, changes)
      },
    })
    process.send!(result, (err: Error | null) => process.exit(err ? 1 : 0))
  } catch {
    process.exit(1)
  }
})
