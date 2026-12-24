// Node.js 22 warns the first time that its SQLite is used. This way it is not during an example.
import 'node:sqlite'
import * as argotic from '../../src/index.ts'
import * as postgres from '../../src/store/postgres.ts'
import * as redis from '../../src/store/redis.ts'
import * as sqlite from '../../src/store/sqlite.ts'
import type { MockServer } from '../../src/testing/index.ts'

/** What the code of a document has opened, and the server that it finds instead of WhatsApp. */
export const installed = {
  server: undefined as MockServer | undefined,
  clients: [] as argotic.Client[],
  /** On Windows the file of a database cannot be deleted until it is closed. */
  databases: [] as { close(): unknown }[],
  errors: [] as Error[],
  onQr: (_text: string): void => undefined
}

/** The client of the library, connected to the simulated server unless it asks for another one. */
export class Client extends argotic.Client {
  constructor(options: argotic.ClientOptions) {
    super({ server: installed.server, ...options })
    if (!options.server) watch(this)
  }
}

export class SessionManager extends argotic.SessionManager {
  constructor({ setup, ...options }: argotic.SessionManagerOptions) {
    super({
      server: installed.server,
      ...options,
      setup: client => {
        watch(client)
        setup?.(client)
      }
    })
  }
}

export function sqliteStore(source: string | sqlite.SqliteDatabase): argotic.Store {
  const store = sqlite.sqliteStore(source)
  // A database that comes from outside is not closed with the store.
  installed.databases.push(typeof source === 'string' ? store : source)
  return store
}

export const postgresStore: typeof postgres.postgresStore = options =>
  closeLater(postgres.postgresStore(options))

export const redisStore: typeof redis.redisStore = options => closeLater(redis.redisStore(options))

function closeLater(store: argotic.Store): argotic.Store {
  installed.databases.push(store)
  return store
}

function watch(client: argotic.Client): void {
  installed.clients.push(client)
  client.on('qr', ({ text }) => installed.onQr(text))
  client.on('error', error => installed.errors.push(error))
}
