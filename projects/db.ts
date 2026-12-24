import type { Pool, QueryResultRow } from 'pg'

export interface Sql {
  query<T extends QueryResultRow = QueryResultRow>(
    statement: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>
}
export interface Database {
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>
}

const schemas = {
  versions: 'b3',
  collections: 'b33',
  background: 'b34',
  unified: 'b35',
  production: 'atom_demo',
} as const
export type Schema = keyof typeof schemas
/** Apply the shared DDL to a fixed deployment namespace. No environment text enters SQL. */
export function unifiedDDL(script: string, schema: 'unified' | 'production'): string {
  return script.replace(/\bb35\b/g, schemas[schema])
}

/** Select a fixed schema, keeping temporary objects out of the trusted namespace. */
export function searchPath(schema: Schema): string {
  return 'SET LOCAL search_path TO pg_catalog,' + schemas[schema] + ',pg_temp'
}

/** Pin every transaction to one pooled connection and discard it if rollback fails. */
export function postgres(pool: Pool, restricted: boolean | Schema = false): Database {
  return {
    async transaction(work) {
      const client = await pool.connect()
      let discard = false
      try {
        await client.query('BEGIN')
        if (typeof restricted === 'string') {
          await client.query('SET LOCAL ROLE atom_b3_app')
          await client.query(searchPath(restricted))
        } else if (restricted) await client.query('SET LOCAL ROLE atom_b1_app')
        await client.query("SET LOCAL statement_timeout='5s'")
        const result = await work(client)
        await client.query('COMMIT')
        return result
      } catch (error) {
        try {
          await client.query('ROLLBACK')
        } catch {
          discard = true
        }
        throw error
      } finally {
        client.release(discard)
      }
    },
  }
}
