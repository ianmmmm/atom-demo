import { Background } from './background.ts'
import { hostedAgent } from '../server/cloud.ts'
import { readFileSync } from 'node:fs'
import { Dynamic, connect } from './dynamic.ts'
import { Versions, remoteRunner } from './versions.ts'
import { Preview } from './preview.ts'
import { mountSite } from './site.ts'
import { Pool } from 'pg'
import { projectGeneration } from './generation.ts'
import { ensure } from '../server/agent/guard.ts'
import { postgres, unifiedDDL } from './db.ts'
import { ProjectStore } from './store.ts'
import { ProjectService } from './service.ts'
import { createProjectApi } from './api.ts'

/** Launch the isolated B1 API only with an explicitly configured database and hostname. */
async function start(): Promise<void> {
  const env = process.env
  const host = env.RENDER_EXTERNAL_HOSTNAME ?? env.PUBLIC_HOSTNAME
  const port = Number(env.PORT ?? 8080)
  ensure(
    env.PROJECT_DATABASE_URL && host && Number.isInteger(port) && port > 0 && port < 65536,
    'CONFIG',
  )
  const production = env.B35_UNIFIED === 'production'
  const unified = production || env.B35_UNIFIED === 'enabled'
  const publicGeneration = env.B35_PUBLIC === 'enabled'
  if (publicGeneration) ensure(production && !env.B35_BROWSER, 'CONFIG')
  if (unified) ensure(!env.B34_BACKGROUND && !env.B3_COLLECTIONS, 'CONFIG')
  const auto = unified || env.B34_BACKGROUND === 'enabled'
  if (auto)
    ensure(!env.B3_DYNAMIC && !env.B1_GENERATION && env.B1_BOOTSTRAP === 'existing', 'CONFIG')
  const preview = auto || env.B2_PREVIEW === 'reviewed'
  const collections = env.B3_COLLECTIONS === 'enabled'
  if (collections) ensure(env.B3_DYNAMIC === 'enabled', 'CONFIG')
  const dynamic =
    env.B3_DYNAMIC === 'enabled'
      ? new Dynamic(
          env.OPERATOR_DIGEST ?? '',
          connect(env.RUNNER_HOST, env.RUNNER_TOKEN),
          collections,
        )
      : undefined
  if (dynamic)
    ensure(env.B3_VERSIONS === 'enabled' && !env.B1_GENERATION && !env.CD_API_KEY, 'CONFIG')
  if (preview)
    ensure(
      (auto || dynamic || env.B1_GENERATION === 'sample') && env.B1_BOOTSTRAP === 'existing',
      'CONFIG',
    )
  const versions = auto || env.B3_VERSIONS === 'enabled'
  if (versions) ensure(preview, 'CONFIG')
  const config = dynamic?.config ?? (await projectGeneration(env))
  const pool = new Pool({
    connectionString: env.PROJECT_DATABASE_URL,
    max: 6,
    connectionTimeoutMillis: 5000,
  })
  pool.on('error', () => console.warn('Project database connection interrupted'))
  try {
    const restricted = env.B1_BOOTSTRAP === 'enabled'
    if (restricted)
      for (const name of ['schema', 'access'])
        await pool.query(readFileSync(new URL('./' + name + '.sql', import.meta.url), 'utf8'))
    await pool.query('SELECT id FROM b1.projects LIMIT 0')
    const schema = production
      ? 'production'
      : unified
        ? 'unified'
        : auto
          ? 'background'
          : collections
            ? 'collections'
            : 'versions'
    if (versions) {
      const script = production ? 'unified' : dynamic && !collections ? 'artifacts' : schema
      const ddl = readFileSync(new URL('./' + script + '.sql', import.meta.url), 'utf8')
      await pool.query(production ? unifiedDDL(ddl, 'production') : ddl)
    }
    const store = new ProjectStore(
      postgres(pool, versions ? schema : restricted || env.B1_BOOTSTRAP === 'existing'),
      unified ? 'unified' : auto,
    )
    let background: Background | undefined
    if (auto) {
      let provider
      try {
        provider = hostedAgent(env)
      } catch {
        console.warn('Invalid background model settings. Generation disabled.')
      }
      const reviewer = unified
        ? new Dynamic(env.OPERATOR_DIGEST ?? '', connect(env.RUNNER_HOST, env.RUNNER_TOKEN), true)
        : undefined
      background = new Background(
        store,
        provider,
        (unified ? env.B35_BROWSER : env.B34_BROWSER)?.trim(),
        reviewer,
        publicGeneration,
      )
    }
    const app = createProjectApi(
      host,
      new ProjectService(store, config, dynamic, background),
      versions
        ? new Versions(
            store,
            background?.reviewer ??
              (auto ? 'browser' : (dynamic ?? remoteRunner(env.RUNNER_HOST, env.RUNNER_TOKEN))),
          )
        : preview
          ? new Preview()
          : undefined,
    )
    mountSite(app, preview)
    await app.listen({ host: '0.0.0.0', port })
    background?.start()
    const shutdown = async () => {
      await app.close()
      await pool.end()
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
  } catch (error) {
    await pool.end()
    throw error
  }
}
start().catch(() => {
  console.error('B1 startup failed. Check database, schema and configuration.')
  process.exitCode = 1
})
