import { Journal, type JournalHost } from './journal.ts'
import { Records, type RecordFormat } from './records.ts'
import type { Collection, MaybePromise, Store } from './store.ts'

/** The part of a store that belongs to one session. */
export class SessionStore {
  readonly store: Store
  readonly session: string
  readonly journal: Journal
  private readonly caches: { clear(): void }[] = []

  constructor(store: Store, session: string, host: JournalHost) {
    this.store = store
    this.session = session
    this.journal = new Journal(store, session, host)
  }

  /** Opens a collection, keeping up to `capacity` of its records in memory. */
  records<T>(collection: Collection, capacity: number, format: RecordFormat<T>): Records<T> {
    const records = new Records(this, collection, capacity, format)
    this.track(records)
    return records
  }

  /** Makes `clear` reach something that keeps stored data in memory. */
  track(cache: { clear(): void }): void {
    this.caches.push(cache)
  }

  async read(collection: Collection, id: string): Promise<Buffer | undefined> {
    const [value] = await this.readAll(collection, [id])
    return value
  }

  readAll(collection: Collection, ids: readonly string[]): MaybePromise<(Buffer | undefined)[]> {
    return this.store.get(this.session, collection, ids)
  }

  list(collection: Collection): MaybePromise<Map<string, Buffer>> {
    return this.store.list(this.session, collection)
  }

  /** Deletes everything about the session. */
  async clear(): Promise<void> {
    await this.journal.settled()
    await this.store.clear(this.session)
    for (const cache of this.caches) cache.clear()
  }
}
