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
export function postgres(pool: Pool, restricted: boolean | 'versions' = false): Database {
  return {
    async transaction(work) {
      const client = await pool.connect()
      let discard = false
      try {
        await client.query('BEGIN')
        if (restricted === 'versions') await client.query('SET LOCAL ROLE atom_b3_app')
        else if (restricted) await client.query('SET LOCAL ROLE atom_b1_app')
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
