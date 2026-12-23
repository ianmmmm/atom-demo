export type Sample = Readonly<{
  id: string
  title: string
  description: string
  hash: string
  code: string
}>
export type Phase = 'idle' | 'loading' | 'ready' | 'stopped' | 'failed'
export type Snapshot = [string, string][]
export const SHELL_VERSION = 'atom-v1'

/** Wrap an exact UTF-8 function body. Preserve every line ending for CSP and source mapping. */
export function wrap(code: string): string {
  if (!code.trim() || new TextEncoder().encode(code).length > 65536 || /[\uD800-\uDFFF]/u.test(code)) {
    throw new Error('Invalid source')
  }
  return (
    '/* ' +
    SHELL_VERSION +
    ' */\n(function(root) {\n"use strict";\n' +
    code +
    '\n})(document.getElementById("app"));'
  )
}
