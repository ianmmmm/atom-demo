import type { Task } from '../shared/tasks.ts'

/** Render one task using the stable record ID for every update. */
export function Row({
  task,
  toggle,
  busy,
}: {
  task: Task
  toggle: (id: string) => void
  busy: boolean
}) {
  return (
    <li>
      <label>
        <input
          type="checkbox"
          checked={task.done}
          disabled={busy}
          onChange={() => toggle(task.id)}
        />
        {task.title}
      </label>
    </li>
  )
}
