import type { Journal } from './journal.ts'
import type { Collection, Store } from './store.ts'
import { joinWaits } from './waits.ts'

export interface RecordFormat<T> {
  restore(bytes: Buffer, id: string): T
  serialize(value: T): Uint8Array
}

/**
 * Records of one collection, with the most recently used in memory. It also remembers which ones do
 * not exist, which is the usual answer for somebody who writes for the first time.
 */
export class Records<T> {
  private readonly store: Store
  private readonly session: string
  private readonly journal: Journal
  private readonly collection: Collection
  private capacity: number
  private readonly format: RecordFormat<T>
  private readonly cache = new Map<string, T | undefined>()
  private readonly loading = new Map<string, Promise<void>>()

  constructor(
    source: { store: Store; session: string; journal: Journal },
    collection: Collection,
    capacity: number,
    format: RecordFormat<T>
  ) {
    this.store = source.store
    this.session = source.session
    this.journal = source.journal
    this.collection = collection
    this.capacity = capacity
    this.format = format
  }

  get size(): number {
    return this.cache.size
  }

  /**
   * Brings records to memory. Returns undefined when there is nothing to wait for, either because
   * they were there or because the store is synchronous.
   */
  load(ids: readonly string[]): Promise<void> | undefined {
    // Loading more than fits would evict the first ones before anybody could use them.
    this.capacity = Math.max(this.capacity, 2 * ids.length)
    const waits: Promise<void>[] = []
    const missing: string[] = []
    for (const id of ids) {
      if (this.cache.has(id)) {
        if (this.isFilling) this.remember(id, this.cache.get(id))
        continue
      }
      const current = this.loading.get(id)
      const pending = this.journal.pending(this.collection, id)
      if (current) waits.push(current)
      else if (pending) this.remember(id, this.decode(id, pending.value as Buffer | undefined))
      else missing.push(id)
    }
    if (missing.length > 0) {
      const values = this.store.get(this.session, this.collection, missing)
      if (values instanceof Promise) waits.push(this.wait(missing, values))
      else this.receive(missing, values)
    }
    return joinWaits(waits)
  }

  /** The record must have been loaded before. */
  get(id: string): T | undefined {
    return this.cache.get(id)
  }

  set(id: string, value: T): void {
    this.write(id, value)
    this.remember(id, value)
  }

  /** Stores a record that nobody is going to need soon, so it is not kept in memory. */
  write(id: string, value: T): void {
    this.journal.put(this.collection, id, this.format.serialize(value))
    this.cache.delete(id)
  }

  delete(id: string): void {
    this.journal.put(this.collection, id, undefined)
    this.remember(id, undefined)
  }

  clear(): void {
    this.cache.clear()
    this.loading.clear()
  }

  private wait(ids: string[], values: Promise<(Buffer | undefined)[]>): Promise<void> {
    const promise = values.then(
      loaded => this.receive(ids, loaded),
      (error: unknown) => {
        for (const id of ids) this.loading.delete(id)
        throw error
      }
    )
    for (const id of ids) this.loading.set(id, promise)
    return promise
  }

  private receive(ids: string[], values: (Buffer | undefined)[]): void {
    for (const [index, id] of ids.entries()) {
      this.loading.delete(id)
      // Something newer may have been written while the store was answering.
      if (!this.cache.has(id)) this.remember(id, this.decode(id, values[index]))
    }
  }

  private decode(id: string, bytes: Buffer | undefined): T | undefined {
    return bytes === undefined ? undefined : this.format.restore(bytes, id)
  }

  /** While there is room for twice as many records, which one was used last does not matter. */
  private get isFilling(): boolean {
    return this.cache.size * 2 > this.capacity
  }

  private remember(id: string, value: T | undefined): void {
    // A Map iterates in insertion order, so reinserting leaves the least used record first.
    if (this.isFilling) this.cache.delete(id)
    this.cache.set(id, value)
    if (this.cache.size > this.capacity) {
      const { value: oldest } = this.cache.keys().next()
      this.cache.delete(oldest!)
    }
  }
}
