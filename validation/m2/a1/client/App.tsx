import { useEffect, useState } from 'react'
import type { Action, Call, Task } from '../shared/tasks.ts'
import { Row } from './Row.tsx'
import './app.css'

/** Read and update the isolated test collection through the injected API. */
export default function App({ call }: { call: Call }) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [title, setTitle] = useState('')
  const [openOnly, setOpenOnly] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState(false)
  const visible = tasks.filter((task) => !openOnly || !task.done)
  async function update(action: Action): Promise<void> {
    setBusy(true)
    setError(false)
    try {
      setTasks(await call(action))
      if (action.type === 'add') setTitle('')
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void update({ type: 'list' })
  }, [call])
  return (
    <main>
      <h1>我的待办</h1>
      <input
        value={title}
        aria-label="待办内容"
        disabled={busy}
        onChange={(e) => setTitle(e.target.value)}
      />
      <button disabled={busy || !title.trim()} onClick={() => void update({ type: 'add', title })}>
        添加
      </button>
      <button aria-pressed={openOnly} onClick={() => setOpenOnly(!openOnly)}>
        只看未完成
      </button>
      {error && <p role="alert">操作失败，请重试</p>}
      <ul>
        {visible.map((task) => (
          <Row
            task={task}
            key={task.id}
            busy={busy}
            toggle={(id) => void update({ type: 'toggle', id })}
          />
        ))}
      </ul>
    </main>
  )
}
