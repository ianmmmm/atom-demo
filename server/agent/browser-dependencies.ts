import {
  browserPackage,
  dependencyLimit,
  ImportFault,
  type ImportIssue,
} from '../execution/import-issue.ts'
import { Fault, record, sensitive, strictJSON } from './guard.ts'

export const dependencyFile = 'package.json'
export type Dependency = Readonly<{ name: string; requested: string | null; imported: boolean }>

function reject(kind: ImportIssue['kind'], name?: string): never {
  throw new ImportFault({
    path: dependencyFile,
    kind,
    ...(name ? { specifier: name } : {}),
  })
}

/** Parse data only. No npm configuration, executable fields, tags, URLs or aliases. */
export function declaredPackages(source?: string): ReadonlyMap<string, string> {
  const ranges = new Map<string, string>()
  if (source === undefined) return ranges
  if (Buffer.byteLength(source) > 4096) reject('DEPENDENCY_LIMIT')
  if (sensitive(source)) throw new Fault('CREDENTIAL')
  let value: unknown
  try {
    value = strictJSON(source)
  } catch (error) {
    if (!(error instanceof Fault)) throw error
    reject('DEPENDENCY_MANIFEST')
  }
  if (!record(value)) reject('DEPENDENCY_MANIFEST')
  if (Object.keys(value).some((key) => key !== 'dependencies')) reject('FORBIDDEN_IMPORT')
  if (!record(value.dependencies)) reject('DEPENDENCY_MANIFEST')
  for (const [name, range] of Object.entries(value.dependencies)) {
    if (!browserPackage(name) || sensitive(name)) reject('FORBIDDEN_IMPORT')
    if (typeof range === 'string' && /[:/\\]/.test(range)) reject('FORBIDDEN_IMPORT')
    if (
      typeof range !== 'string' ||
      !/^[~^]?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(range)
    )
      reject('DEPENDENCY_VERSION', name)
    ranges.set(name, range)
  }
  if (ranges.size > dependencyLimit) reject('DEPENDENCY_LIMIT')
  return ranges
}

/** Combine static references with explicit constraints without downloading unused declarations. */
export function dependencySummary(source: string | undefined, imports: Set<string>): Dependency[] {
  const ranges = declaredPackages(source)
  const names = new Set([...ranges.keys(), ...imports])
  if (names.size > dependencyLimit) reject('DEPENDENCY_LIMIT')
  return [...names].sort().map((name) => ({
    name,
    requested: ranges.get(name) ?? null,
    imported: imports.has(name),
  }))
}
