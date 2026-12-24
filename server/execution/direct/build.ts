import { mkdtemp, writeFile, readFile, mkdir, copyFile, rm } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { candidate, type Candidate, templateSpec } from '../candidate.ts'
import { digest, ensure } from '../../agent/guard.ts'
import { child } from './child.ts'
import { unpack, type Bundle } from './artifact.ts'

/** Build a reviewed full-stack snapshot from the repository root. Never expose this as a public API. */
export async function compile(
  input: Candidate,
  approvedHash: string,
  signal: AbortSignal,
): Promise<Bundle> {
  const checked = candidate(input.files)
  ensure(checked.inputHash === input.inputHash && checked.inputHash === approvedHash, 'STALE')
  ensure(!signal.aborted, 'CANCELLED')
  for (const [name, version] of Object.entries(templateSpec.packages))
    ensure(
      JSON.parse(await readFile(resolve('node_modules', name, 'package.json'), 'utf8')).version ===
        version,
      'TOOLCHAIN',
    )
  const dir = await mkdtemp(resolve('jobs/project-'))
  try {
    for (const f of checked.files) {
      const file = join(dir, f.path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, f.source, { flag: 'wx' })
    }
    await copyFile('server/execution/direct/entry.tsx.in', join(dir, 'entry.tsx'))
    await copyFile('validation/m2/a1/template.d.ts', join(dir, 'template.d.ts'))
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          target: 'ES2023',
          jsx: 'react-jsx',
          strict: true,
          types: [],
          moduleResolution: 'Bundler',
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
        },
      }),
    )
    const opts = { cwd: dir, maxBytes: 65536, signal, timeout: 90000 }
    await child(
      process.execPath,
      [
        '--max-old-space-size=240',
        resolve('node_modules/typescript/bin/tsc'),
        '--project',
        'tsconfig.json',
        '--pretty',
        'false',
      ],
      { ...opts, failure: 'TYPECHECK' },
    )
    await child(
      process.execPath,
      ['--max-old-space-size=240', resolve('validation/m2/a2/builder.mjs')],
      { ...opts, failure: 'BUNDLE' },
    )
    const js = await readFile(join(dir, 'frontend/client.js'), 'utf8')
    const css = await readFile(join(dir, 'frontend/style.css'), 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return ''
      throw e
    })
    const api = await readFile(join(dir, 'backend/api.mjs'), 'utf8')
    const inputHash = checked.inputHash
    const release = digest(JSON.stringify([inputHash, js, css, api]))
    ensure(!signal.aborted, 'CANCELLED')
    return unpack({ inputHash, js, css, api, release }, { inputHash, release })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
