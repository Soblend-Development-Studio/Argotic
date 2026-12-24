import type { SessionStore } from '../store/session-store.ts'
import { LtHash } from './lthash.ts'
import type { StateCollection, StateEntry } from './mutations.ts'

const BUCKETS = 64
const VERSION_SIZE = 6
const TAG_SIZE = 16
const MAC_SIZE = 32
const ENTRY_SIZE = TAG_SIZE + MAC_SIZE

/** From the beginning of what identifies a setting to the signature of its value. */
type Bucket = Map<string, Buffer>

/**
 * What this device remembers of a collection. It is not its values, but the signature of each one,
 * because the hash of the collection needs the old one when a value changes. They are stored in
 * groups: an account can have thousands of contacts, and a record for each of them would take more
 * space than what it contains.
 */
export class LocalCollection {
  /** Undefined until it is synchronised for the first time. */
  version: number | undefined
  hash = new LtHash()
  private readonly storage: SessionStore
  private readonly name: StateCollection
  private readonly buckets = new Map<number, Bucket>()
  private readonly changed = new Set<number>()

  private constructor(storage: SessionStore, name: StateCollection) {
    this.storage = storage
    this.name = name
  }

  static async load(storage: SessionStore, name: StateCollection): Promise<LocalCollection> {
    await storage.journal.settled()
    const collection = new LocalCollection(storage, name)
    const stored = await storage.read('app-state', name)
    if (stored) {
      collection.version = stored.readUIntBE(0, VERSION_SIZE)
      collection.hash = new LtHash(Buffer.from(stored.subarray(VERSION_SIZE)))
    }
    return collection
  }

  /** Forgets everything, to start again from a complete copy. */
  clear(): void {
    this.version = undefined
    this.hash = new LtHash()
    for (let number = 0; number < BUCKETS; number++) {
      this.buckets.set(number, new Map())
      this.changed.add(number)
    }
  }

  /** Reads what `apply` needs. */
  async prepare(entries: readonly StateEntry[]): Promise<void> {
    const missing = [...new Set(entries.map(bucketOf))].filter(number => !this.buckets.has(number))
    if (missing.length === 0) return
    const ids = missing.map(number => this.idOf(number))
    const values = await this.storage.readAll('app-state-value', ids)
    for (const [position, number] of missing.entries()) {
      this.buckets.set(number, unpack(values[position]))
    }
  }

  apply(entry: StateEntry): void {
    const { indexMac, valueMac, isRemoval } = entry
    const number = bucketOf(entry)
    const bucket = this.buckets.get(number)!
    const tag = indexMac.toString('latin1', 0, TAG_SIZE)
    const previous = bucket.get(tag)
    if (previous) this.hash.remove(previous)
    if (isRemoval) {
      bucket.delete(tag)
    } else {
      this.hash.add(valueMac)
      bucket.set(tag, valueMac)
    }
    this.changed.add(number)
  }

  async save(version: number): Promise<void> {
    const { journal } = this.storage
    this.version = version
    const header = Buffer.alloc(VERSION_SIZE)
    header.writeUIntBE(version, 0, VERSION_SIZE)
    journal.put('app-state', this.name, Buffer.concat([header, this.hash.bytes]))
    for (const number of this.changed) {
      const bucket = this.buckets.get(number)!
      journal.put('app-state-value', this.idOf(number), bucket.size > 0 ? pack(bucket) : undefined)
    }
    this.changed.clear()
    await journal.settled()
  }

  private idOf(bucket: number): string {
    return `${this.name}/${bucket}`
  }
}

function bucketOf({ indexMac }: StateEntry): number {
  return indexMac[0] % BUCKETS
}

function pack(bucket: Bucket): Buffer {
  return Buffer.concat([...bucket].flatMap(([tag, mac]) => [Buffer.from(tag, 'latin1'), mac]))
}

function unpack(bytes: Buffer | undefined): Bucket {
  const bucket: Bucket = new Map()
  if (!bytes) return bucket
  for (let start = 0; start < bytes.length; start += ENTRY_SIZE) {
    const tag = bytes.toString('latin1', start, start + TAG_SIZE)
    bucket.set(tag, bytes.subarray(start + TAG_SIZE, start + ENTRY_SIZE))
  }
  return bucket
}
