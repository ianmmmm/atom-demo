import { searchPath, unifiedDDL } from '../db.ts'
import { books } from '../../validation/m2/b2c/books.ts'
export { books }
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { response } from '../../tests/agent-fixture.ts'
import type { Profile } from '../../server/agent/profiles.ts'
import { fullStack } from '../../server/agent/profiles.ts'
import { ProjectStore } from '../store.ts'
import { projectGeneration } from '../generation.ts'
import { ProjectService } from '../service.ts'

/** Use the application role and a new ephemeral database. Never read deployment variables. */
export async function database(
  versions: boolean | 'collections' | 'background' | 'unified' | 'production' = false,
) {
  const db = new PGlite()
  for (const name of [
    'schema',
    'access',
    ...(versions ? ['versions'] : []),
    ...(versions === 'unified' ? ['unified'] : []),
    ...(versions === 'background' ? ['background'] : []),
    ...(versions === 'collections' ? ['collections'] : []),
  ])
    await db.exec(await readFile(new URL('../' + name + '.sql', import.meta.url), 'utf8'))
  if (versions === 'production') {
    const ddl = await readFile(new URL('../unified.sql', import.meta.url), 'utf8')
    await db.exec(ddl)
    await db.exec(unifiedDDL(ddl, 'production'))
  }
  const store = new ProjectStore(
    {
      transaction: (work) =>
        db.transaction(async (tx) => {
          await tx.query(versions ? 'SET LOCAL ROLE atom_b3_app' : 'SET LOCAL ROLE atom_b1_app')
          if (versions) await tx.query(searchPath(versions === true ? 'versions' : versions))
          return work(tx)
        }),
    },
    versions === 'unified' || versions === 'production' ? 'unified' : versions === 'background',
  )
  return { db, store }
}

export const fakeEnv = {
  API_URL: 'https://provider.invalid/v1',
  MODEL: 'offline',
  CD_API_KEY: 'synthetic-wire-canary-123',
  B1_GENERATION: 'enabled',
}
type State = { profile: Profile | null; ref: string | null; allowedProfiles: Profile[] }
type Step = (state: State) => [string, object] | Response
type Source = { path: string; source: string }
const select =
  (profile: Profile): Step =>
  () => ['select_runtime', { profile, reason: 'offline fixture' }]
const write =
  (files: readonly Source[]): Step =>
  (s) => [
    'write_files',
    {
      baseRef: s.ref,
      changes: files.map((file) => ({ op: 'put', ...file })),
    },
  ]
const check: Step = (s) => ['check_project', { ref: s.ref }]
const finish: Step = (s) => [
  'finish',
  { outcome: 'draft', ref: s.ref, reason: null, message: null },
]
export const create = (profile: Profile, files: readonly Source[]) => [
  select(profile),
  write(files),
  check,
  finish,
]

export const bookGoal = '做一个云端书单，可以添加书籍、标记已读，前后端共享书籍类型。'
export const bookEdit = '在标题下方显示已读数量，保留原有功能。'
export const firstBook = create(fullStack, books)
export const editBook: Step[] = [
  (s) => [
    'read_project',
    { target: 'file', ref: s.ref, path: 'client/App.tsx', startLine: null, endLine: null },
  ],
  write([
    {
      path: 'client/App.tsx',
      source: books[0]!.source.replace(
        '</h1>',
        '</h1><p>已读 {books.filter(b=>b.read).length} 本</p>',
      ),
    },
  ]),
  check,
  finish,
]
export const unavailable: Step = () => new Response('private upstream failure', { status: 503 })

/** Drive the actual Responses adapter with synthetic HTTP replies. No network fallback. */
export async function offlineService(store: ProjectStore, steps: Step[]) {
  const requests: {
    url: string
    headers: Headers
    redirect?: string
    body: string
    state: State
  }[] = []
  const config = await projectGeneration(fakeEnv, async (url, options) => {
    const body = String(options?.body)
    const state: State = JSON.parse(JSON.parse(body).input[0].content)
    const n = requests.push({
      url: String(url),
      headers: new Headers(options?.headers),
      redirect: options?.redirect,
      body,
      state,
    })
    const step = steps[n - 1]
    if (!step) throw new Error('Unexpected transport request')
    const reply = step(state)
    return reply instanceof Response ? reply : Response.json(response(reply[0], reply[1], n))
  })
  return { service: new ProjectService(store, config), requests }
}
