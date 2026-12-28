import { createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Files are processed in parts of this size, and encrypting one takes about a millisecond. */
export const PIECE_SIZE = 262_144

type Pieces = AsyncIterable<Uint8Array>

export async function collect(pieces: Pieces): Promise<Buffer> {
  const parts: Uint8Array[] = []
  for await (const piece of pieces) parts.push(piece)
  return Buffer.concat(parts)
}

export interface Glimpse {
  /** Undefined if the file is larger than the limit. */
  start: Buffer | undefined
  /** Gives everything, with what had already been read. */
  whole: AsyncIterable<Uint8Array>
}

/** Reads a file to memory unless it is larger than the limit. */
export async function peek(pieces: Pieces, limit: number): Promise<Glimpse> {
  const iterator = pieces[Symbol.asyncIterator]()
  const parts: Uint8Array[] = []
  let size = 0
  while (size <= limit) {
    const next = await iterator.next()
    if (next.done) return { start: Buffer.concat(parts), whole: Readable.from(parts) }
    parts.push(next.value)
    size += next.value.length
  }
  async function* everything(): AsyncGenerator<Uint8Array> {
    yield* parts
    yield* { [Symbol.asyncIterator]: () => iterator }
  }
  return { start: undefined, whole: everything() }
}

/** `path` appears when the file is complete and has been verified, never before. */
export async function save(pieces: Pieces, path: string): Promise<void> {
  const partial = `${path}.part`
  try {
    await pipeline(pieces, createWriteStream(partial))
    await rename(partial, path)
  } catch (error) {
    await rm(partial, { force: true })
    throw error
  }
}

export function toStream(pieces: Pieces): Readable {
  return Readable.from(pieces, { objectMode: false })
}

/** Calls `observe` with each piece that goes by. */
export async function* watch(
  pieces: Pieces,
  observe: (piece: Uint8Array) => void
): AsyncGenerator<Uint8Array> {
  for await (const piece of pieces) {
    observe(piece)
    yield piece
  }
}
