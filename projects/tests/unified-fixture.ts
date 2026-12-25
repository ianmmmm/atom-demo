import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { response } from '../../tests/agent-fixture.ts'
import { digest } from '../../server/agent/guard.ts'
import { fullStack, type Profile } from '../../server/agent/profiles.ts'
import { candidate, type Candidate } from '../../server/execution/candidate.ts'
import { hostedAgent } from '../../server/cloud.ts'
import { create, database, fakeEnv } from './wire.ts'
import { Dynamic } from '../dynamic.ts'
import { Background, browserId } from '../background.ts'
import { ProjectService } from '../service.ts'
import type { Input } from '../../server/agent/context.ts'

const contract = {
  defaults: { name: '' },
  actions: { create: { kind: 'add', args: { name: 'Paper' }, expect: { name: 'Paper' } } },
}
const client = `import {useState,useEffect} from 'react'
type Row={id:string,name:string}
type Action={type:'list'}|{type:'create',name:string}
export default function App({call}:{call:(a:Action)=>Promise<Row[]>}){
 const [rows,set]=useState<Row[]|null>(null)
 useEffect(()=>{void call({type:'list'}).then(set)},[])
 if(!rows)return <p>Loading</p>
 return <button onClick={()=>call({type:'create',name:'Paper'}).then(set).catch(()=>set(rows))}>Items {rows.length}</button>
}`
const files = [
  { path: 'client/App.tsx', source: client },
  {
    path: 'server/api.ts',
    source: `import type {Store} from '@atom/server'
 export default async function api(action:{type:'list'}|{type:'create',name:string},store:Store<{id:string,name:string}>){
 if(action.type==='create')await store.add({name:action.name}); return store.list()}`,
  },
  { path: 'shared/contract.ts', source: 'export default ' + JSON.stringify(contract) },
]
export const auth = 'Bearer fixture-only'
/** Synthetic model and runner transport. Only the fixed React fixture and actual host bridge are bundled. */
export async function unifiedFixture(
  options: {
    publicGeneration?: boolean
    browserSource?: string
    browserManifest?: { initial: string; repair: string; upgrade?: string }
    rejectedWrites?: number
    managed?: 'direct' | 'repair'
    repair?: boolean
    correction?: boolean
    choose?: (allowed: Profile[]) => Profile
  } = {},
) {
  const { db, store } = await database(options.publicGeneration ? 'production' : 'unified')
  const token = await store.session(),
    owner = digest(token)
  const requests: {
    allowed: Profile[]
    instructions: string
    input: Input
    baseVersions?: Record<string, string>
    check?: { diagnostic?: string; resolved?: Record<string, string> }
  }[] = []
  let rejections = options.rejectedWrites ?? 0
  const calls: string[] = [],
    builds: string[] = []
  const reviewer = new Dynamic(
    digest('fixture-only'),
    async (path, payload) => {
      if (path === '/build') {
        const { files: input, approvedHash: inputHash } = payload as {
          files: Candidate['files']
          approvedHash: string
        }
        assert.equal(inputHash, candidate(input).inputHash)
        builds.push(inputHash)
        if (options.repair && builds.length === 1) return { diagnostic: 'BUNDLE' }
        const source = input.find((f) => f.path === 'client/App.tsx')!.source
        assert.equal(source.trim(), client)
        const entry = await readFile(
          new URL('../../server/execution/direct/entry.tsx.in', import.meta.url),
          'utf8',
        )
        const result = await build({
          stdin: { contents: entry, resolveDir: process.cwd(), loader: 'tsx' },
          bundle: true,
          minify: true,
          write: false,
          jsx: 'automatic',
          define: { 'process.env.NODE_ENV': '"production"' },
          plugins: [
            {
              name: 'fixed',
              setup(ctx) {
                ctx.onResolve({ filter: /^\.\/client\/App\.tsx$/ }, () => ({
                  namespace: 'test',
                  path: 'App.tsx',
                }))
                ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
                  contents: source,
                  loader: 'tsx',
                  resolveDir: process.cwd(),
                }))
              },
            },
          ],
        })
        const js = result.outputFiles[0]!.text,
          css = '',
          api = 'synthetic'
        return {
          bundle: {
            js,
            css,
            api,
            inputHash,
            release: digest(JSON.stringify([inputHash, js, css, api])),
          },
        }
      }
      assert.equal(path, '/execute')
      const { rows, action, release } = structuredClone(payload) as {
        rows: unknown[]
        action: { type: string; name: string }
        release: string
      }
      if (action.type === 'create') rows.push({ id: randomUUID(), name: action.name })
      return { release, rows, value: rows }
    },
    true,
  )
  const config = hostedAgent(fakeEnv, async (_url, init) => {
    const body = String(init?.body)
    const request = JSON.parse(body)
    const state = JSON.parse(request.input[0].content)
    const allowed: Profile[] = state.allowedProfiles
    requests.push({
      allowed,
      baseVersions: state.baseVersions,
      instructions: request.instructions,
      input: JSON.parse(request.input[1].content),
      ...(state.staticPassed && request.input.at(-1)?.output
        ? { check: JSON.parse(request.input.at(-1).output) }
        : {}),
    })
    const profile: Profile =
      state.profile ??
      options.choose?.(allowed) ??
      (allowed.includes(fullStack)
        ? fullStack
        : allowed.includes('react-ts-v1')
          ? 'react-ts-v1'
          : allowed[0]!)
    const full = profile === fullStack
    calls.push(full ? 'fullstack' : 'browser')
    if (state.profile === 'react-ts-v1' && !state.ref && rejections > 0) {
      rejections--
      return Response.json(
        response(
          'write_files',
          {
            baseRef: null,
            changes: [
              {
                op: 'put',
                path: 'client/App.tsx',
                source: "// rejected-canary\nimport {Snowflake} from 'lucide-react/icons'",
              },
            ],
          },
          calls.length,
        ),
      )
    }
    if (full && options.correction && calls.length === 1)
      return Response.json({ ...response('finish', {}, 1), output: [] })
    const builtin = options.managed && full
    const source = full
      ? builtin
        ? [
            files[0]!,
            { path: 'server/api.ts', source: 'export default "atom:collection-v1"' },
            options.managed === 'repair' && !state.ref
              ? { path: 'shared/contract.ts', source: files[2]!.source.replace('Paper', 'Wrong') }
              : files[2]!,
          ]
        : files
      : profile === 'static-js-v1'
        ? [
            {
              path: 'client/main.js',
              source: 'document.getElementById("root").textContent = "JS fixture"',
            },
          ]
        : [
            {
              path: 'client/App.tsx',
              source:
                options.browserSource ??
                'export default function App(){return <p>Browser fixture</p>}',
            },
          ]
    const upgrade =
      !full &&
      state.ref &&
      options.browserManifest?.upgrade &&
      requests.at(-1)?.input.goal === '升级 clsx'
    const plan = create(
      profile,
      upgrade
        ? [{ path: 'package.json', source: options.browserManifest!.upgrade! }]
        : !full && options.browserManifest && !state.ref
          ? [...source, { path: 'package.json', source: options.browserManifest.initial }]
          : !full && options.browserManifest && state.staticPassed && !state.buildPassed
            ? [{ path: 'package.json', source: options.browserManifest.repair }]
            : builtin &&
                options.managed === 'repair' &&
                state.ref &&
                !state.buildPassed &&
                state.staticPassed
              ? [files[2]!]
              : state.profile && state.ref
                ? [{ path: source[0]!.path, source: source[0]!.source + '\n'.repeat(calls.length) }]
                : source,
    )
    const index = !state.profile
      ? 0
      : !state.ref || state.ref === state.baseRef || (state.staticPassed && !state.buildPassed)
        ? 1
        : !state.staticPassed
          ? 2
          : 3
    const next = plan[index]!(state)
    assert(!(next instanceof Response))
    return Response.json(response(next[0], next[1], calls.length))
  })
  const createWorker = () =>
    new Background(
      store,
      config,
      options.publicGeneration ? undefined : browserId(owner),
      reviewer,
      options.publicGeneration,
    )
  const worker = createWorker()
  const service = new ProjectService(store, undefined, undefined, worker)
  return {
    db,
    store,
    token,
    owner,
    calls,
    requests,
    builds,
    worker,
    createWorker,
    service,
    reviewer,
  }
}
