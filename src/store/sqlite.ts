import { asBuffer } from '../bytes.ts'
import type { Collection, Store, StoreWrite } from './store.ts'

interface SqliteStatement {
  run(...parameters: unknown[]): unknown
  get(...parameters: unknown[]): unknown
  all(...parameters: unknown[]): unknown[]
}

/** What `node:sqlite` and `better-sqlite3` databases have in common. */
export interface SqliteDatabase {
  exec(sql: string): unknown
  prepare(sql: string): SqliteStatement
  close(): unknown
}

interface RecordRow {
  id: string
  value: Uint8Array
}

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS argotic_records (
    session TEXT NOT NULL,
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    value BLOB NOT NULL,
    PRIMARY KEY (session, collection, id)
  ) WITHOUT ROWID;
`

/**
 * Keeps sessions in a SQLite file, or in an open database of `node:sqlite` or `better-sqlite3`.
 * A database passed in is not closed by the store.
 */
export function sqliteStore(source: string | SqliteDatabase): Store {
  if (typeof source !== 'string') return new SqliteStore(source, false)
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  return new SqliteStore(new DatabaseSync(source), true)
}

class SqliteStore implements Store {
  private readonly database: SqliteDatabase
  private readonly owned: boolean
  private readonly statements: Record<
    'get' | 'list' | 'put' | 'remove' | 'clear' | 'sessions' | 'begin' | 'commit' | 'rollback',
    SqliteStatement
  >

  constructor(database: SqliteDatabase, owned: boolean) {
    this.database = database
    this.owned = owned
    database.exec(SCHEMA)
    const where = 'WHERE session = ? AND collection = ?'
    this.statements = {
      get: database.prepare(`SELECT value FROM argotic_records ${where} AND id = ?`),
      list: database.prepare(`SELECT id, value FROM argotic_records ${where}`),
      put: database.prepare(
        `INSERT INTO argotic_records (session, collection, id, value) VALUES (?, ?, ?, ?)
         ON CONFLICT (session, collection, id) DO UPDATE SET value = excluded.value`
      ),
      remove: database.prepare(`DELETE FROM argotic_records ${where} AND id = ?`),
      clear: database.prepare('DELETE FROM argotic_records WHERE session = ?'),
      sessions: database.prepare('SELECT DISTINCT session FROM argotic_records'),
      begin: database.prepare('BEGIN IMMEDIATE'),
      commit: database.prepare('COMMIT'),
      rollback: database.prepare('ROLLBACK')
    }
  }

  get(session: string, collection: Collection, ids: readonly string[]): (Buffer | undefined)[] {
    return ids.map(id => {
      const row = this.statements.get.get(session, collection, id) as RecordRow | undefined
      return row && asBuffer(row.value)
    })
  }

  list(session: string, collection: Collection): Map<string, Buffer> {
    const rows = this.statements.list.all(session, collection) as RecordRow[]
    return new Map(rows.map(({ id, value }) => [id, asBuffer(value)]))
  }

  commit(session: string, writes: readonly StoreWrite[]): void {
    const { begin, commit, rollback, put, remove } = this.statements
    begin.run()
    try {
      for (const { collection, id, value } of writes) {
        if (value === undefined) remove.run(session, collection, id)
        else put.run(session, collection, id, value)
      }
      commit.run()
    } catch (error) {
      rollback.run()
      throw error
    }
  }

  clear(session: string): void {
    this.statements.clear.run(session)
  }

  sessions(): string[] {
    const rows = this.statements.sessions.all() as { session: string }[]
    return rows.map(({ session }) => session)
  }

  close(): void {
    if (this.owned) this.database.close()
  }
}
