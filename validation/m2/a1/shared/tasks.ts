export type Task = { id: string; title: string; done: boolean }
export type Action =
  | { type: 'list' }
  | { type: 'add'; title: string }
  | { type: 'toggle'; id: string }
export type Call = (action: Action) => Promise<Task[]>
