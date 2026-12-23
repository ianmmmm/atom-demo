import { defineConfig } from 'vite'

export default defineConfig({
  root: 'web',
  envDir: false,
  publicDir: false,
  build: {
    outDir: '../dist',
    emptyOutDir: false,
    target: 'es2023',
    manifest: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/prettier/plugins/babel.')) return 'reader-js'
          if (/\/prettier\/plugins\/(html|postcss)\./.test(id)) return 'reader-markup'
        },
      },
    },
  },
})
