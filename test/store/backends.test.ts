import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import BetterSqlite from 'better-sqlite3'
import { Redis } from 'ioredis'
import pg from 'pg'
import { memoryStore } from '../../src/store/memory.ts'
import { postgresStore } from '../../src/store/postgres.ts'
import { redisStore } from '../../src/store/redis.ts'
import { sqliteStore } from '../../src/store/sqlite.ts'
import type { Store } from '../../src/store/store.ts'
import { startRedis } from '../support/redis.ts'

const directory = mkdtempSync(join(tmpdir(), 'argotic-'))
const temporaryFile = () => join(directory, `${randomUUID()}.db`)

const { ARGOTIC_TEST_POSTGRES_URL, ARGOTIC_TEST_REDIS_URL } = process.env
const postgres = ARGOTIC_TEST_POSTGRES_URL ? undefined : await startPostgres()
const postgresUrl = ARGOTIC_TEST_POSTGRES_URL ?? postgres!.url

after(async () => {
  await postgres?.stop()
  rmSync(directory, { recursive: true, force: true })
})

/** PostgreSQL compiled to WebAssembly. */
async function startPostgres(): Promise<{ url: string; stop(): Promise<void> }> {
  const db = await PGlite.create()
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 4 })
  await server.start()
  return {
    url: `postgres://postgres@${server.getServerConn()}/postgres`,
    async stop() {
      await server.stop()
      await db.close()
    }
  }
}

interface Backend {
  store: Store
  /** Closes what the store does not own. */
  release?: () => unknown
}

const backends: Record<string, (context: TestContext) => Backend | Promise<Backend>> = {
  memory: () => ({ store: memoryStore() }),
  'node:sqlite': () => ({ store: sqliteStore(temporaryFile()) }),
  'better-sqlite3': () => {
    const database = new BetterSqlite(temporaryFile())
    return { store: sqliteStore(database), release: () => database.close() }
  },
  'postgres by URL': () => ({ store: postgresStore(postgresUrl) }),
  'postgres with a pool': () => {
    const pool = new pg.Pool({ connectionString: postgresUrl, max: 1 })
    const store = postgresStore({ connection: pool, table: 'bot "sessions"' })
    return { store, release: () => pool.end() }
  },
  'redis by URL': async context => ({
    store: redisStore(ARGOTIC_TEST_REDIS_URL ?? (await startRedis(context)))
  }),
  'redis with a client': async context => {
    const client = new Redis(ARGOTIC_TEST_REDIS_URL ?? (await startRedis(context)))
    const store = redisStore({ connection: client, prefix: 'bots' })
    return { store, release: () => client.quit() }
  }
}

const bytes = (...values: number[]) => Buffer.from(values)

for (const [name, open] of Object.entries(backends)) {
  test(`${name} keeps, replaces and deletes records`, async context => {
    const { store, release } = await open(context)
    const session = randomUUID()
    const everyByte = Buffer.from(Array.from({ length: 256 }, (_, value) => value))
    await store.commit(session, [
      { collection: 'prekey', id: '1', value: bytes(1) },
      { collection: 'prekey', id: '2', value: everyByte },
      { collection: 'lid', id: '1', value: bytes(3) },
      { collection: 'lid', id: "o'neil:1@lid", value: bytes() }
    ])
    const found = await store.get(session, 'prekey', ['2', 'missing', '1'])
    assert.deepEqual(found, [everyByte, undefined, bytes(1)])
    assert.ok(Buffer.isBuffer(found[0]))
    assert.deepEqual(await store.get(session, 'lid', ["o'neil:1@lid"]), [bytes()])

    await store.commit(session, [
      { collection: 'prekey', id: '1', value: bytes(9, 9) },
      { collection: 'prekey', id: '2', value: undefined },
      { collection: 'prekey', id: 'never existed', value: undefined }
    ])
    assert.deepEqual(await store.list(session, 'prekey'), new Map([['1', bytes(9, 9)]]))
    assert.deepEqual(await store.list(session, 'devices'), new Map())
    await store.clear(session)
    await store.close()
    await release?.()
  })

  test(`${name} isolates sessions`, async context => {
    const { store, release } = await open(context)
    const [first, second] = [randomUUID(), randomUUID()]
    await store.commit(first, [{ collection: 'account', id: 'self', value: bytes(1) }])
    await store.commit(second, [{ collection: 'account', id: 'self', value: bytes(2) }])
    assert.deepEqual(await store.get(first, 'account', ['self']), [bytes(1)])
    const names = await store.sessions()
    assert.ok(names.includes(first) && names.includes(second))
    await store.clear(first)
    assert.deepEqual(await store.get(first, 'account', ['self']), [undefined])
    assert.deepEqual(await store.get(second, 'account', ['self']), [bytes(2)])
    assert.ok(!(await store.sessions()).includes(first))
    await store.clear(second)
    await store.close()
    await release?.()
  })
}

test('node:sqlite keeps the data in the file', () => {
  const file = temporaryFile()
  const first = sqliteStore(file)
  void first.commit('main', [{ collection: 'account', id: 'self', value: bytes(7) }])
  void first.close()
  const second = sqliteStore(file)
  assert.deepEqual(second.get('main', 'account', ['self']), [bytes(7)])
  void second.close()
})

test('a failed SQLite commit leaves nothing behind', () => {
  const store = sqliteStore(temporaryFile())
  assert.throws(() =>
    store.commit('main', [
      { collection: 'prekey', id: '1', value: bytes(1) },
      { collection: 'prekey', id: null as unknown as string, value: bytes(2) }
    ])
  )
  assert.deepEqual(store.list('main', 'prekey'), new Map())
  void store.close()
})
