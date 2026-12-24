import { asBuffer } from '../bytes.ts'
import type { Collection, Store, StoreWrite } from './store.ts'

/** Keeps everything in memory. Sessions have to be paired again when the process ends. */
export function memoryStore(): Store {
  return new MemoryStore()
}

class MemoryStore implements Store {
  private readonly records = new Map<string, Map<Collection, Map<string, Buffer>>>()

  get(session: string, collection: Collection, ids: readonly string[]): (Buffer | undefined)[] {
    const found = this.records.get(session)?.get(collection)
    return ids.map(id => found?.get(id))
  }

  list(session: string, collection: Collection): Map<string, Buffer> {
    return new Map(this.records.get(session)?.get(collection))
  }

  commit(session: string, writes: readonly StoreWrite[]): void {
    let collections = this.records.get(session)
    if (!collections) {
      collections = new Map()
      this.records.set(session, collections)
    }
    for (const { collection, id, value } of writes) {
      let entries = collections.get(collection)
      if (!entries) {
        entries = new Map()
        collections.set(collection, entries)
      }
      if (value === undefined) entries.delete(id)
      else entries.set(id, asBuffer(value))
    }
  }

  clear(session: string): void {
    this.records.delete(session)
  }

  sessions(): string[] {
    return [...this.records.keys()]
  }

  close(): void {
    this.records.clear()
  }
}
