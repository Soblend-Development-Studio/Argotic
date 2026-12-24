import type { MediaDetails } from '../file.ts'
import { skip, take, type Parser } from './parser.ts'

const EXIF_SEGMENT = 0xe1
const ORIENTATION_TAG = 0x0112
/** From this orientation on, the image is stored lying on its side. */
const FIRST_SIDEWAYS_ORIENTATION = 5

// Segments that describe a frame, except the ones in the same range that are tables.
const FIRST_FRAME = 0xc0
const LAST_FRAME = 0xcf
const TABLES: ReadonlySet<number> = new Set([0xc4, 0xc8, 0xcc])

export function* parseJpeg(): Parser {
  let sideways = false
  yield skip(2)
  for (;;) {
    const header = yield take(4)
    if (header?.[0] !== 0xff) return {}
    const marker = header[1]
    const length = header.readUInt16BE(2) - 2
    if (marker >= FIRST_FRAME && marker <= LAST_FRAME && !TABLES.has(marker)) {
      const frame = yield take(5)
      if (!frame) return {}
      const [height, width] = [frame.readUInt16BE(1), frame.readUInt16BE(3)]
      return sideways ? { width: height, height: width } : { width, height }
    }
    if (marker === EXIF_SEGMENT) {
      const segment = yield take(length)
      if (!segment) return {}
      sideways = orientationOf(segment) >= FIRST_SIDEWAYS_ORIENTATION
    } else {
      yield skip(length)
    }
  }
}

function orientationOf(segment: Buffer): number {
  if (segment.toString('latin1', 0, 4) !== 'Exif' || segment.length < 14) return 1
  const tiff = segment.subarray(6)
  const littleEndian = tiff[0] === 0x49
  const uint16 = (offset: number) =>
    littleEndian ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)
  const directory = littleEndian ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  if (directory + 2 > tiff.length) return 1
  const entries = uint16(directory)
  for (let index = 0; index < entries; index++) {
    const entry = directory + 2 + index * 12
    if (entry + 12 > tiff.length) return 1
    if (uint16(entry) === ORIENTATION_TAG) return uint16(entry + 8)
  }
  return 1
}

export function* parsePng(): Parser {
  yield skip(16)
  const size = yield take(8)
  return size ? { width: size.readUInt32BE(0), height: size.readUInt32BE(4) } : {}
}

export function* parseGif(): Parser {
  yield skip(6)
  const size = yield take(4)
  return size ? { width: size.readUInt16LE(0), height: size.readUInt16LE(2) } : {}
}

export function* parseWebp(): Parser {
  yield skip(12)
  const chunk = yield take(18)
  return chunk ? readWebpChunk(chunk) : {}
}

/** The first chunk of a WebP is different depending on how the image is compressed. */
function readWebpChunk(chunk: Buffer): MediaDetails {
  const content = chunk.subarray(8)
  switch (chunk.toString('latin1', 0, 4)) {
    case 'VP8X':
      return {
        width: content.readUIntLE(4, 3) + 1,
        height: content.readUIntLE(7, 3) + 1,
        animated: (content[0] & 0x02) !== 0
      }
    case 'VP8L': {
      const bits = content.readUInt32LE(1)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, animated: false }
    }
    case 'VP8 ':
      return {
        width: content.readUInt16LE(6) & 0x3fff,
        height: content.readUInt16LE(8) & 0x3fff,
        animated: false
      }
    default:
      return {}
  }
}
