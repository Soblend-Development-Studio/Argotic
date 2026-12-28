import { randomUUID } from 'node:crypto'
import { probeFile } from './probe/probe.ts'

/** Name of a sticker and of who made it, which WhatsApp shows when somebody touches it. */
export interface StickerCredits {
  pack?: string
  author?: string
  /** What the sticker expresses, to find it later. */
  emojis?: readonly string[]
}

const RIFF_HEADER_SIZE = 12
const CHUNK_HEADER_SIZE = 8
const EXTENDED_SIZE = 10
const HAS_ALPHA = 0x10
const HAS_EXIF = 0x08
/** A little-endian TIFF directory with one entry: the tag 0x5741, which WhatsApp invented. */
const EXIF_HEADER = Buffer.from('49492a00080000000100415707000000000016000000', 'hex')
const EXIF_LENGTH_OFFSET = 14

interface Chunk {
  name: string
  content: Buffer
}

/** Writes the credits inside a WebP. The image stays as it was. */
export function signSticker(webp: Uint8Array, credits: StickerCredits): Buffer {
  const chunks = readChunks(Buffer.from(webp)).filter(({ name }) => name !== 'EXIF')
  if (chunks[0]?.name !== 'VP8X') chunks.unshift(describeImage(webp, chunks))
  const extended = Buffer.from(chunks[0].content)
  extended[0] |= HAS_EXIF
  chunks[0] = { name: 'VP8X', content: extended }
  return writeChunks([...chunks, { name: 'EXIF', content: composeExif(credits) }])
}

function composeExif({ pack = '', author = '', emojis = [] }: StickerCredits): Buffer {
  const details = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': randomUUID(),
      'sticker-pack-name': pack,
      'sticker-pack-publisher': author,
      emojis
    })
  )
  const header = Buffer.from(EXIF_HEADER)
  header.writeUInt32LE(details.length, EXIF_LENGTH_OFFSET)
  return Buffer.concat([header, details])
}

/** A simple WebP has no place to say that there is something else in the file. */
function describeImage(webp: Uint8Array, [image]: readonly Chunk[]): Chunk {
  const { width = 1, height = 1 } = probeFile(webp).details
  const content = Buffer.alloc(EXTENDED_SIZE)
  const hasAlpha = image.name === 'VP8L' && (image.content[4] & HAS_ALPHA) !== 0
  if (hasAlpha) content[0] = HAS_ALPHA
  content.writeUIntLE(width - 1, 4, 3)
  content.writeUIntLE(height - 1, 7, 3)
  return { name: 'VP8X', content }
}

function readChunks(webp: Buffer): Chunk[] {
  const chunks: Chunk[] = []
  let offset = RIFF_HEADER_SIZE
  while (offset + CHUNK_HEADER_SIZE <= webp.length) {
    const name = webp.toString('latin1', offset, offset + 4)
    const start = offset + CHUNK_HEADER_SIZE
    const size = webp.readUInt32LE(offset + 4)
    chunks.push({ name, content: webp.subarray(start, start + size) })
    offset = start + size + (size % 2)
  }
  return chunks
}

function writeChunks(chunks: readonly Chunk[]): Buffer {
  const parts = chunks.flatMap(({ name, content }) => {
    const header = Buffer.alloc(CHUNK_HEADER_SIZE)
    header.write(name, 'latin1')
    header.writeUInt32LE(content.length, 4)
    // Each chunk starts at an even position.
    return [header, content, Buffer.alloc(content.length % 2)]
  })
  const body = Buffer.concat([Buffer.from('WEBP'), ...parts])
  const header = Buffer.alloc(CHUNK_HEADER_SIZE)
  header.write('RIFF', 'latin1')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}
