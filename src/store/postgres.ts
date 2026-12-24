import { createRequire } from 'node:module'
import type { Collection, Store, StoreWrite } from './store.ts'

/** The part of a `pg` pool that the store uses. */
export interface PostgresPool {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
  end(): Promise<void>
}

interface RecordRow {
  id: string
  value: Buffer
}

export interface PostgresOptions {
  /** `postgres://user:password@host/database`, or a pool that is already open. */
  connection: string | PostgresPool
  /** Created if it does not exist. Defaults to `argotic_records`. */
  table?: string
}

/** Keeps sessions in PostgreSQL. A pool passed in is not closed by the store. */
export function postgresStore(options: PostgresOptions | string): Store {
  const { connection, table = 'argotic_records' } =
    typeof options === 'string' ? { connection: options } : options
  if (typeof connection !== 'string') return new PostgresStore(connection, table, false)
  const { Pool } = createRequire(import.meta.url)('pg') as {
    Pool: new (config: { connectionString: string }) => PostgresPool
  }
  return new PostgresStore(new Pool({ connectionString: connection }), table, true)
}

class PostgresStore implements Store {
  private readonly pool: PostgresPool
  private readonly table: string
  private readonly owned: boolean
  private ready: Promise<unknown> | undefined

  constructor(pool: PostgresPool, table: string, owned: boolean) {
    this.pool = pool
    this.table = `"${table.replaceAll('"', '""')}"`
    this.owned = owned
  }

  async get(
    session: string,
    collection: Collection,
    ids: readonly string[]
  ): Promise<(Buffer | undefined)[]> {
    const rows = await this.query<RecordRow>(
      `SELECT id, value FROM ${this.table}
       WHERE session = $1 AND collection = $2 AND id = ANY($3::text[])`,
      [session, collection, ids]
    )
    const found = new Map(rows.map(({ id, value }) => [id, value]))
    return ids.map(id => found.get(id))
  }

  async list(session: string, collection: Collection): Promise<Map<string, Buffer>> {
    const rows = await this.query<RecordRow>(
      `SELECT id, value FROM ${this.table} WHERE session = $1 AND collection = $2`,
      [session, collection]
    )
    return new Map(rows.map(({ id, value }) => [id, value]))
  }

  /** One statement is atomic by itself, which saves the round trips of a transaction. */
  async commit(session: string, writes: readonly StoreWrite[]): Promise<void> {
    const saved = writes.filter(({ value }) => value !== undefined)
    const removed = writes.filter(({ value }) => value === undefined)
    await this.query(
      `WITH removed AS (
         DELETE FROM ${this.table} AS record
         USING unnest($5::text[], $6::text[]) AS target (collection, id)
         WHERE record.session = $1
           AND record.collection = target.collection
           AND record.id = target.id
       )
       INSERT INTO ${this.table} (session, collection, id, value)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bytea[])
       ON CONFLICT (session, collection, id) DO UPDATE SET value = excluded.value`,
      [
        session,
        saved.map(({ collection }) => collection),
        saved.map(({ id }) => id),
        saved.map(({ value }) => value),
        removed.map(({ collection }) => collection),
        removed.map(({ id }) => id)
      ]
    )
  }

  async clear(session: string): Promise<void> {
    await this.query(`DELETE FROM ${this.table} WHERE session = $1`, [session])
  }

  async sessions(): Promise<string[]> {
    const rows = await this.query<{ session: string }>(`SELECT DISTINCT session FROM ${this.table}`)
    return rows.map(({ session }) => session)
  }

  async close(): Promise<void> {
    if (this.owned) await this.pool.end()
  }

  private async query<Row>(text: string, values?: unknown[]): Promise<Row[]> {
    await (this.ready ??= this.createTable())
    const { rows } = await this.pool.query(text, values)
    return rows as Row[]
  }

  private async createTable(): Promise<void> {
    try {
      await this.pool.query(
        `CREATE TABLE IF NOT EXISTS ${this.table} (
           session text NOT NULL,
           collection text NOT NULL,
           id text NOT NULL,
           value bytea NOT NULL,
           PRIMARY KEY (session, collection, id)
         )`
      )
    } catch (error) {
      this.ready = undefined
      throw error
    }
  }
}
