import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { AgentConfig } from '../server/agent/service.ts'
import { digest, ensure } from '../server/agent/guard.ts'
import { fullStack } from '../server/agent/profiles.ts'
import { sources as fixtures } from '../validation/m2/b2c/source.ts'
import { bookRevisions, createBook, createTodo, revisions } from './prompts.ts'

const app = 'client/App.tsx',
  css = 'client/app.css'
const file = (path: string) =>
  readFileSync(new URL('../validation/m2/a1/' + path, import.meta.url), 'utf8')
const put = (path: string, source: string) => ({ op: 'put', path, source })
const initial = [app, css, 'client/Row.tsx', 'shared/tasks.ts', 'server/api.ts'].map((path) =>
  put(path, file(path)),
)
const variants: Record<string, string[]> = {
  [app]: [
    file(app),
    file(app).replace(
      '</h1>',
      '</h1>\n      <p>已完成 {tasks.filter((task) => task.done).length} 项</p>',
    ),
  ],
  [css]: [file(css), file(css).replace('#193c33', '#172554').replace('#195f49', '#244fe2')],
}

/** Deterministic fixtures for the public B1 review. Only exact, disclosed examples are recognized. */
export function sampleConfig(preview = false): AgentConfig {
  const model = 'atom-fixed-todo'
  return {
    mode: 'replay',
    limits: 'user-controlled',
    context: { budget: 65536 },
    model: {
      model,
      async send(body, signal) {
        signal.throwIfAborted()
        const { input } = JSON.parse(body)
        const state = JSON.parse(input[0].content) as {
          profile: string | null
          baseRef: string | null
          ref: string | null
          staticPassed: boolean
          files: { path: string; hash: string }[]
        }
        const { goal } = JSON.parse(input[1].content) as { goal: string }
        const call = (name: string, args: object) =>
          JSON.stringify({
            model,
            id: randomUUID(),
            status: 'completed',
            // Protocol-only synthetic counts. No provider or billing is involved.
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            output: [
              {
                type: 'function_call',
                status: 'completed',
                call_id: randomUUID(),
                name,
                arguments: JSON.stringify(args),
              },
            ],
          })
        const decline = (message: string) =>
          call('finish', { outcome: 'unsupported', reason: 'scope', ref: null, message })
        if (state.staticPassed)
          return call('finish', { outcome: 'draft', ref: state.ref, reason: null, message: null })
        if (state.ref !== state.baseRef) return call('check_project', { ref: state.ref })
        if (preview) {
          if (!state.ref) {
            if (goal !== createTodo && goal !== createBook)
              return decline('请从待办清单或阅读书单示例开始。')
            if (!state.profile)
              return call('select_runtime', { profile: fullStack, reason: '预审全栈样本' })
            const files = goal === createBook ? fixtures.book1.files : fixtures.todo1.files
            return call('write_files', {
              baseRef: null,
              changes: files.map((f) => put(f.path, f.source)),
            })
          }
          const book = state.files.some((f) => f.path === 'shared/book.ts')
          const [base, counted] = book
            ? [fixtures.book1, fixtures.book2]
            : [fixtures.todo1, fixtures.todo2]
          const [add, remove] = book ? bookRevisions : [revisions[0], revisions[2]]
          if (goal !== add && goal !== remove) return decline('请选择输入框上方的示例修改。')
          const [from, to] = goal === add ? [base, counted] : [counted, base]
          if (
            state.profile !== fullStack ||
            state.files.length !== from.files.length ||
            !from.files.every((f) =>
              state.files.some((entry) => entry.path === f.path && entry.hash === digest(f.source)),
            )
          )
            return decline('当前草稿不适用这项修改，请选择另一项示例。')
          return call('write_files', {
            baseRef: state.ref,
            changes: [put(app, to.files.find((f) => f.path === app)!.source)],
          })
        }
        if (!state.ref) {
          if (goal !== createTodo) return decline('当前仅开放待办样本。请选择示例需求开始。')
          if (!state.profile)
            return call('select_runtime', { profile: fullStack, reason: '固定待办样本' })
          return call('write_files', { baseRef: null, changes: initial })
        }
        const index = revisions.findIndex((item) => item === goal)
        if (index < 0 || state.profile !== fullStack)
          return decline('当前为固定样本，请选择输入框上方的示例修改。')
        const path = index % 2 ? css : app
        const sources = variants[path]!
        const current = state.files.find((f) => f.path === path)?.hash
        ensure(
          sources.some((source) => digest(source) === current),
          'SNAPSHOT_CONFLICT',
        )
        const source = sources[index < 2 ? 1 : 0]!
        if (current === digest(source)) return decline('当前草稿已经是这个状态，请选择另一项修改。')
        return call('write_files', { baseRef: state.ref, changes: [put(path, source)] })
      },
    },
  }
}
