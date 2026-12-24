import { decode, type MessageType } from './codec.ts'
import { ProtoReader, WireType } from './wire.ts'

/** The tag of a field and its length, or its value if it is a number, never take more than this. */
const MAX_HEADER = 15
const EMPTY = Buffer.alloc(0)

/** One field of a message, without decoding what it has. */
export interface RawField {
  number: number
  /** With its tag, so that it is a message by itself. */
  whole: Buffer
  /** Only what it has. Empty if it is a number. */
  content: Buffer
}

/** Goes through the fields of a message without decoding them, which costs almost nothing. */
export function* splitFields(bytes: Uint8Array): Generator<RawField> {
  const reader = new ProtoReader(bytes)
  while (reader.position < bytes.length) yield readField(reader)
}

/** The same for a message that is still arriving. Only the last field stays in memory. */
export async function* splitStream(pieces: AsyncIterable<Uint8Array>): AsyncGenerator<RawField> {
  let waiting: Uint8Array[] = []
  let available = 0
  let needed = MAX_HEADER
  for await (const piece of pieces) {
    waiting.push(piece)
    available += piece.length
    if (available < needed) continue
    const reader = new ProtoReader(Buffer.concat(waiting, available))
    needed = MAX_HEADER
    while (available - reader.position >= MAX_HEADER) {
      const size = sizeOfNext(reader)
      if (reader.position + size > available) {
        needed = size
        break
      }
      yield readField(reader)
    }
    waiting = [reader.buffer.subarray(reader.position)]
    available -= reader.position
  }
  yield* splitFields(Buffer.concat(waiting, available))
}

/**
 * Decodes a big message field by field: each part is a message with only one of them. The rest of
 * the process can go on between one part and the next.
 */
export function* decodeParts<T>(type: MessageType<T>, bytes: Uint8Array): Generator<T> {
  for (const { whole } of splitFields(bytes)) yield decode(type, whole)
}

function readField(reader: ProtoReader): RawField {
  const start = reader.position
  const tag = reader.varint32()
  let content: Buffer = EMPTY
  if ((tag & 7) === WireType.Bytes) content = reader.bytes()
  else reader.skip(tag & 7)
  return { number: tag >>> 3, whole: reader.buffer.subarray(start, reader.position), content }
}

/** Bytes that the next field takes, even if they have not arrived. Its header must be complete. */
function sizeOfNext(reader: ProtoReader): number {
  const start = reader.position
  const wireType = reader.varint32() & 7
  if (wireType === WireType.Bytes) {
    const length = reader.varint32()
    reader.position += length
  } else {
    reader.skip(wireType)
  }
  const size = reader.position - start
  reader.position = start
  return size
}
