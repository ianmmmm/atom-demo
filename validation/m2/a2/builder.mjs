import { build } from 'vite'
import { resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'

/** Only the fixed platform adapter selects entry points and outputs. */
async function bundle(server) {
  await build({
    root: process.cwd(),
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'silent',
    esbuild: { jsx: 'automatic' },
    build: {
      ssr: server ? 'server/api.ts' : false,
      outDir: server ? 'backend' : 'frontend',
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: {
        input: resolve(server ? 'server/api.ts' : 'entry.tsx'),
        output: {
          entryFileNames: server ? 'api.mjs' : 'client.js',
          assetFileNames: 'style[extname]',
          inlineDynamicImports: true,
        },
      },
    },
  })
}
try {
  await bundle(true)
  await bundle(false)
  await writeFile('bundled', 'ok', { flag: 'wx' })
} catch {
  console.error('BUNDLE_FAILED')
  process.exitCode = 1
}
