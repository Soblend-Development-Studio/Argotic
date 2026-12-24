import type { MediaDetails } from '../file.ts'
import { roundSeconds } from './audio.ts'
import { skip, take, type Parser, type Step } from './parser.ts'

// Inside `moov` and `trak` there are more boxes. Those of the rest are not needed.
const CONTAINERS: ReadonlySet<string> = new Set(['moov', 'trak'])

/** The longest of the headers that are read. */
const MAX_HEADER_SIZE = 112

/** MP4, and what is built in the same way: MOV, 3GP and M4A. */
export function* parseMp4(): Parser {
  const details: MediaDetails = {}
  yield* parseBoxes(details)
  return details
}

function* parseBoxes(details: MediaDetails): Generator<Step, void, Buffer | undefined> {
  for (;;) {
    const header = yield take(8)
    if (!header) return
    const declared = header.readUInt32BE(0)
    const type = header.toString('latin1', 4, 8)
    let size = declared - 8
    if (declared === 1) {
      const large = yield take(8)
      if (!large) return
      size = Number(large.readBigUInt64BE()) - 16
    }
    // A box without size goes on until the end of the file.
    if (size < 0) return
    if (CONTAINERS.has(type)) continue
    if (type === 'mvhd' || type === 'tkhd') {
      const content = yield take(Math.min(size, MAX_HEADER_SIZE))
      if (!content) return
      size -= content.length
      if (type === 'mvhd') readMovieHeader(content, details)
      else readTrackHeader(content, details)
    }
    yield skip(size)
  }
}

function readMovieHeader(content: Buffer, details: MediaDetails): void {
  const isLong = content[0] === 1
  const timescale = content.readUInt32BE(isLong ? 20 : 12)
  const duration = isLong ? Number(content.readBigUInt64BE(24)) : content.readUInt32BE(16)
  if (timescale > 0 && duration > 0) details.seconds = roundSeconds(duration / timescale)
}

/** Only the tracks of video have a size. Phones record lying down and rotate it with a matrix. */
function readTrackHeader(content: Buffer, details: MediaDetails): void {
  const matrix = content[0] === 1 ? 52 : 40
  const width = content.readUInt32BE(matrix + 36) >>> 16
  const height = content.readUInt32BE(matrix + 40) >>> 16
  if (width === 0 || height === 0 || details.width !== undefined) return
  const isSideways = content.readInt32BE(matrix) === 0 && content.readInt32BE(matrix + 16) === 0
  details.width = isSideways ? height : width
  details.height = isSideways ? width : height
}
