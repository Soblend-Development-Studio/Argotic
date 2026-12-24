import { ByteReader, ByteWriter } from '../signal/bytes.ts'
import type { SessionStore } from '../store/session-store.ts'

const CAPACITY = 256

export interface SentEntry {
  id: string
  chat: string
  /** The encoded message, without anything that depends on who receives it. */
  message: Buffer
  timestamp: number
}

const writer = new ByteWriter()

/**
 * The last messages sent, for the devices that could not decrypt one and ask for it again. They are
 * stored, so those requests can also be answered after a restart, in a fixed number of records that
 * are used in turns.
 */
export class SentLog {
  private readonly storage: SessionStore
  /** Serialized, because almost none of them is ever asked for. */
  private readonly entries = new Map<string, Buffer>()
  private count = 0

  constructor(storage: SessionStore) {
    this.storage = storage
    storage.track({ clear: () => this.reset() })
  }

  async load(): Promise<void> {
    const stored = [...(await this.storage.list('sent-message')).values()].map(bytes => ({
      ...restore(bytes),
      bytes
    }))
    stored.sort((left, right) => left.count - right.count)
    this.reset()
    for (const { count, entry, bytes } of stored) {
      this.entries.set(entry.id, bytes)
      this.count = count + 1
    }
  }

  add(entry: SentEntry): void {
    const slot = this.count % CAPACITY
    const bytes = serialize(this.count++, entry)
    this.storage.journal.put('sent-message', String(slot), bytes)
    this.entries.delete(entry.id)
    this.entries.set(entry.id, bytes)
    if (this.entries.size > CAPACITY) {
      const { value: oldest } = this.entries.keys().next()
      this.entries.delete(oldest!)
    }
  }

  find(id: string): SentEntry | undefined {
    const bytes = this.entries.get(id)
    return bytes && restore(bytes).entry
  }

  private reset(): void {
    this.entries.clear()
    this.count = 0
  }
}

function serialize(count: number, { id, chat, message, timestamp }: SentEntry): Buffer {
  return writer
    .reset()
    .uint32(count)
    .uint32(Math.floor(timestamp / 1000))
    .block(Buffer.from(id))
    .block(Buffer.from(chat))
    .block(message)
    .finish()
}

function restore(bytes: Buffer): { count: number; entry: SentEntry } {
  const reader = new ByteReader(bytes)
  const count = reader.uint32()
  const timestamp = reader.uint32() * 1000
  const id = reader.block().toString()
  const chat = reader.block().toString()
  return { count, entry: { id, chat, message: reader.block(), timestamp } }
}
