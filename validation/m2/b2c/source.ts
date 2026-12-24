import { readFileSync } from 'node:fs'
import { candidate } from '../../../server/execution/candidate.ts'
import { books } from './books.ts'
const todo = [
  'client/App.tsx',
  'client/Row.tsx',
  'client/app.css',
  'server/api.ts',
  'shared/tasks.ts',
].map((path) => ({
  path,
  source: readFileSync(new URL('../a1/' + path, import.meta.url), 'utf8'),
}))
/** Two pre-reviewed revisions per sample. No user-supplied paths, compiler options or commands. */
function withCount(files: typeof books, expression: string) {
  return files.map((file) =>
    file.path === 'client/App.tsx'
      ? {
          path: file.path,
          source: file.source.replace('</h1>', '</h1><p className="stat">' + expression + '</p>'),
        }
      : file,
  )
}
export const sources = {
  todo1: candidate(todo),
  todo2: candidate(withCount(todo, '已完成 {tasks.filter(t=>t.done).length} / {tasks.length}')),
  book1: candidate(books),
  book2: candidate(withCount(books, '已读 {books.filter(b=>b.read).length} / {books.length}')),
}
