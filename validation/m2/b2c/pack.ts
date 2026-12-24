import { writeFile } from 'node:fs/promises'
import { compile } from '../../../server/execution/direct/build.ts'
import { sources } from './source.ts'
import { catalog, type Sample } from './policy.ts'

const manifest: Record<string, string> = {}
for (const name of Object.keys(catalog) as Sample[]) {
  const bundle = await compile(sources[name], catalog[name], AbortSignal.timeout(150000))
  await writeFile('releases/' + name + '.json', JSON.stringify(bundle), { flag: 'wx' })
  manifest[name] = bundle.release
  console.log('Built', name, bundle.release)
}
await writeFile('releases/manifest.json', JSON.stringify(manifest), { flag: 'wx' })
