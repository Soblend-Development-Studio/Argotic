import { createRequire } from 'node:module'
import { ArgoticError } from '../errors.ts'
import { COLLECTIONS, type Collection, type Store, type StoreWrite } from './store.ts'

interface RedisTransaction {
  hset(key: string, ...pairs: (string | Buffer)[]): unknown
  hdel(key: string, ...fields: string[]): unknown
  exec(): Promise<[error: Error | null, result: unknown][] | null>
}

/** The part of an `ioredis` client that the store uses. */
export interface RedisClient {
  hmgetBuffer(key: string, ...fields: string[]): Promise<(Buffer | null)[]>
  hgetallBuffer(key: string): Promise<Record<string, Buffer>>
  del(...keys: string[]): Promise<number>
  sadd(key: string, member: string): Promise<number>
  srem(key: string, member: string): Promise<number>
  smembers(key: string): Promise<string[]>
  multi(): RedisTransaction
  quit(): Promise<unknown>
}

export interface RedisOptions {
  /** `redis://user:password@host:port/db`, or a client that is already open. */
  connection: string | RedisClient
  /** Goes in front of every key. Defaults to `argotic`. */
  prefix?: string
}

/** Keeps sessions in Redis. A client passed in is not closed by the store. */
export function redisStore(options: RedisOptions | string): Store {
  const { connection, prefix = 'argotic' } =
    typeof options === 'string' ? { connection: options } : options
  if (typeof connection !== 'string') return new RedisStore(connection, prefix, false)
  const { Redis } = createRequire(import.meta.url)('ioredis') as {
    Redis: new (url: string) => RedisClient
  }
  return new RedisStore(new Redis(connection), prefix, true)
}

class RedisStore implements Store {
  private readonly client: RedisClient
  private readonly prefix: string
  private readonly owned: boolean
  private readonly known = new Set<string>()

  constructor(client: RedisClient, prefix: string, owned: boolean) {
    this.client = client
    this.prefix = prefix
    this.owned = owned
  }

  async get(
    session: string,
    collection: Collection,
    ids: readonly string[]
  ): Promise<(Buffer | undefined)[]> {
    const values = await this.client.hmgetBuffer(this.key(session, collection), ...ids)
    return values.map(value => value ?? undefined)
  }

  async list(session: string, collection: Collection): Promise<Map<string, Buffer>> {
    return new Map(Object.entries(await this.client.hgetallBuffer(this.key(session, collection))))
  }

  async commit(session: string, writes: readonly StoreWrite[]): Promise<void> {
    if (!this.known.has(session)) {
      await this.client.sadd(`${this.prefix}:sessions`, session)
      this.known.add(session)
    }
    const transaction = this.client.multi()
    for (const { collection, id, value } of writes) {
      const key = this.key(session, collection)
      if (value === undefined) transaction.hdel(key, id)
      else transaction.hset(key, id, value as Buffer)
    }
    const results = await transaction.exec()
    const failure = results?.find(([error]) => error)?.[0]
    if (!results || failure) {
      throw new ArgoticError('STORE_FAILED', 'Redis rejected a transaction', { cause: failure })
    }
  }

  async clear(session: string): Promise<void> {
    await this.client.del(...COLLECTIONS.map(collection => this.key(session, collection)))
    await this.client.srem(`${this.prefix}:sessions`, session)
    this.known.delete(session)
  }

  sessions(): Promise<string[]> {
    return this.client.smembers(`${this.prefix}:sessions`)
  }

  async close(): Promise<void> {
    if (this.owned) await this.client.quit()
  }

  /** The braces keep the keys of a session in one slot of a Redis cluster. */
  private key(session: string, collection: Collection): string {
    return `${this.prefix}:{${session}}:${collection}`
  }
}
