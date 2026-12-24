import { defineConfig } from 'vite'
export default defineConfig({
  root: 'projects/web',
  envDir: false,
  publicDir: false,
  build: { outDir: '../dist', target: 'es2023', emptyOutDir: true },
})
