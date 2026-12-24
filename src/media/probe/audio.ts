import type { MediaDetails } from '../file.ts'
import { skip, take, type Parser } from './parser.ts'

const WAVEFORM_BARS = 64
const OPUS_RATE = 48_000
const PAGE_HEADER_SIZE = 27

/** Ogg pages carry packets of sound, and the time at which the last one of each page ends. */
export function* parseOgg(): Parser {
  const packets: number[] = []
  let rate = 0
  let delay = 0
  let end = 0
  let packet = 0
  for (let page = 0; ; page++) {
    const header = yield take(PAGE_HEADER_SIZE)
    if (header?.toString('latin1', 0, 4) !== 'OggS') break
    const position = Number(header.readBigInt64LE(6))
    if (position > 0) end = position
    const segments = yield take(header[26])
    if (!segments) break
    const size = segments.reduce((total, segment) => total + segment, 0)
    if (page === 0) {
      const codec = yield take(size)
      if (!codec) break
      ;({ rate, delay } = readOggCodec(codec))
      continue
    }
    // A packet goes on while its segments are full, even in the next page.
    for (const segment of segments) {
      packet += segment
      if (segment === 255) continue
      packets.push(packet)
      packet = 0
    }
    yield skip(size)
  }
  if (rate === 0) return {}
  const seconds = roundSeconds((end - delay) / rate)
  return rate === OPUS_RATE ? { seconds, waveform: estimateWaveform(packets) } : { seconds }
}

function readOggCodec(packet: Buffer): { rate: number; delay: number } {
  if (packet.toString('latin1', 0, 8) === 'OpusHead') {
    return { rate: OPUS_RATE, delay: packet.readUInt16LE(10) }
  }
  if (packet.toString('latin1', 1, 7) === 'vorbis') {
    return { rate: packet.readUInt32LE(12), delay: 0 }
  }
  return { rate: 0, delay: 0 }
}

/**
 * How the sound looks, from how much each moment of it occupies. Decoding it would need a codec,
 * and Opus spends more bytes on a voice than on a silence.
 */
function estimateWaveform(packets: readonly number[]): Buffer {
  // The first packet has the title of the recording instead of sound.
  const sound = packets.slice(1)
  const bars = Array.from({ length: WAVEFORM_BARS }, (_, bar) => {
    const start = Math.floor((bar * sound.length) / WAVEFORM_BARS)
    const end = Math.max(start + 1, Math.floor(((bar + 1) * sound.length) / WAVEFORM_BARS))
    const part = sound.slice(start, end)
    return part.reduce((total, size) => total + size, 0) / Math.max(1, part.length)
  })
  const quietest = Math.min(...bars)
  const range = Math.max(...bars) - quietest
  return Buffer.from(bars.map(bar => (range > 0 ? ((bar - quietest) / range) * 100 : 0)))
}

const MPEG_BITRATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
}
const MPEG_RATES = [44_100, 48_000, 32_000]
const LAYER_3 = 1

/** Adds up the frames, because the ones of an MP3 with variable bitrate have different sizes. */
export function* parseMp3(): Parser {
  let seconds = 0
  let header = yield take(4)
  if (header?.toString('latin1', 0, 3) === 'ID3') {
    const tag = yield take(6)
    if (!tag) return {}
    // The size has seven bits in each byte.
    yield skip((tag[2] << 21) | (tag[3] << 14) | (tag[4] << 7) | tag[5])
    header = yield take(4)
  }
  while (header) {
    const frame = readMp3Frame(header)
    if (!frame) break
    seconds += frame.seconds
    yield skip(frame.size - 4)
    header = yield take(4)
  }
  return seconds > 0 ? { seconds: roundSeconds(seconds) } : {}
}

function readMp3Frame(header: Buffer): { size: number; seconds: number } | undefined {
  const [sync, kind, format] = header
  const version = (kind >> 3) & 3
  const bitrateIndex = format >> 4
  const rateIndex = (format >> 2) & 3
  if (sync !== 0xff || kind < 0xe0 || version === 1 || ((kind >> 1) & 3) !== LAYER_3) {
    return undefined
  }
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return undefined
  const isVersion1 = version === 3
  const samples = isVersion1 ? 1152 : 576
  const rate = MPEG_RATES[rateIndex] / (isVersion1 ? 1 : version === 2 ? 2 : 4)
  const bitrate = MPEG_BITRATES[isVersion1 ? 1 : 2][bitrateIndex] * 1000
  const padding = (format >> 1) & 1
  return {
    size: Math.floor(((samples / 8) * bitrate) / rate) + padding,
    seconds: samples / rate
  }
}

export function* parseWav(): Parser {
  yield skip(12)
  let byteRate = 0
  for (;;) {
    const chunk = yield take(8)
    if (!chunk) return {}
    const size = chunk.readUInt32LE(4)
    const name = chunk.toString('latin1', 0, 4)
    if (name === 'data') {
      return byteRate > 0 ? { seconds: roundSeconds(size / byteRate) } : {}
    }
    let left = size + (size % 2)
    if (name === 'fmt ') {
      const format = yield take(16)
      if (!format) return {}
      byteRate = format.readUInt32LE(8)
      left -= format.length
    }
    yield skip(left)
  }
}

/** The protocol has whole seconds, and zero would look like a file that is not known. */
export function roundSeconds(seconds: number): NonNullable<MediaDetails['seconds']> {
  return Math.max(1, Math.round(seconds))
}
