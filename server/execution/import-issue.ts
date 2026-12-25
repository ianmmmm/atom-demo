import { Fault } from '../agent/guard.ts'
import { isBuiltin } from 'node:module'

export const dependencyLimit = 8

/** Only registry package roots. Relative paths, subpaths and platform modules are separate. */
export function browserPackage(name: string): boolean {
  return (
    name.length <= 100 &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) &&
    !name.includes('..') &&
    !name.startsWith('@atom/') &&
    !['react', 'react-dom', 'node_modules', 'constructor', 'prototype'].includes(name) &&
    !isBuiltin(name)
  )
}

/** The parser passes metadata only. Never log a source excerpt, external URL or command. */
export type ImportIssue = Readonly<{
  kind:
    | 'PACKAGE'
    | 'MISSING_ENTRY'
    | 'MISSING_FILE'
    | 'EXTENSION'
    | 'CSS_RESOURCE'
    | 'FORBIDDEN_IMPORT'
    | 'DEPENDENCY_LIMIT'
    | 'DEPENDENCY_MANIFEST'
    | 'DEPENDENCY_VERSION'
  path: string
  line?: number
  column?: number
  specifier?: string
}>

/** Preserve the original refusal code across the parser IPC boundary. */
export class ImportFault extends Fault {
  constructor(readonly diagnostic: ImportIssue) {
    super(diagnostic.kind === 'MISSING_ENTRY' ? 'MISSING_ENTRY' : 'IMPORT_DENIED')
  }
}

/** Report only a platform-defined entry path when an atomic file batch is incomplete. */
export function requireEntries(paths: ReadonlySet<string>, entries: readonly string[]): void {
  for (const path of entries) {
    if (!paths.has(path)) throw new ImportFault({ kind: 'MISSING_ENTRY', path })
  }
}
