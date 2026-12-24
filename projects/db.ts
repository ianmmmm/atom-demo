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

/** Pin every transaction to one pooled connection and discard it if rollback fails. */
export function postgres(
  pool: Pool,
  restricted: boolean | 'versions' | 'collections' | 'background' = false,
): Database {
  return {
    async transaction(work) {
      const client = await pool.connect()
      let discard = false
      try {
        await client.query('BEGIN')
        if (
          restricted === 'background' ||
          restricted === 'versions' ||
          restricted === 'collections'
        ) {
          await client.query('SET LOCAL ROLE atom_b3_app')
          await client.query(
            restricted === 'background'
              ? 'SET LOCAL search_path TO pg_catalog,b34,pg_temp'
              : restricted === 'collections'
                ? 'SET LOCAL search_path TO pg_catalog, b33, pg_temp'
                : 'SET LOCAL search_path TO pg_catalog, b3, pg_temp',
          )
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
