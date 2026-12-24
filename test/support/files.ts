/** The smallest files that have what is read from them. */

export function jpeg(width: number, height: number, orientation = 1): Buffer {
  const exif = Buffer.concat([
    Buffer.from('Exif\0\0II*\0', 'latin1'),
    Buffer.from([8, 0, 0, 0, 1, 0]),
    Buffer.from([0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0]),
    Buffer.alloc(4)
  ])
  const frame = Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, 3])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe1, exif),
    segment(0xe2, Buffer.alloc(3000)),
    segment(0xc0, frame),
    Buffer.alloc(200, 1)
  ])
}

function segment(marker: number, content: Buffer): Buffer {
  const size = content.length + 2
  return Buffer.concat([Buffer.from([0xff, marker, size >> 8, size & 255]), content])
}

export function png(width: number, height: number): Buffer {
  const file = Buffer.alloc(80)
  file.write('\x89PNG\r\n\x1a\n', 'latin1')
  file.write('\0\0\0\rIHDR', 8, 'latin1')
  file.writeUInt32BE(width, 16)
  file.writeUInt32BE(height, 20)
  return file
}

/** With transparency or movement, which is how most stickers are. */
export function webp(width: number, height: number, isAnimated = false): Buffer {
  const file = Buffer.alloc(100)
  file.write('RIFF\0\0\0\0WEBPVP8X\n\0\0\0', 'latin1')
  file[20] = isAnimated ? 0x12 : 0x10
  file.writeUIntLE(width - 1, 24, 3)
  file.writeUIntLE(height - 1, 27, 3)
  return file
}

/** A voice message with a packet of the given size for every 20 ms. */
export function voice(packets: readonly number[]): Buffer {
  const head = Buffer.alloc(19)
  head.write('OpusHead\x01\x01', 'latin1')
  head.writeUInt16LE(312, 10)
  const pages = [
    oggPage(0, [head]),
    oggPage(0, [Buffer.from('OpusTags\0\0\0\0\0\0\0\0', 'latin1')])
  ]
  for (let start = 0; start < packets.length; start += 50) {
    const part = packets.slice(start, start + 50)
    const position = 312 + (start + part.length) * 960
    pages.push(
      oggPage(
        position,
        part.map(size => Buffer.alloc(size, 0x55))
      )
    )
  }
  return Buffer.concat(pages)
}

function oggPage(position: number, packets: readonly Buffer[]): Buffer {
  const segments = packets.flatMap(({ length }) => [
    ...Array.from({ length: Math.floor(length / 255) }, () => 255),
    length % 255
  ])
  const header = Buffer.alloc(27)
  header.write('OggS')
  header.writeBigInt64LE(BigInt(position), 6)
  header[26] = segments.length
  return Buffer.concat([header, Buffer.from(segments), ...packets])
}

/** Frames of 1152 samples at 44.1 kHz, after a title. */
export function mp3(frames: number): Buffer {
  const title = Buffer.from('ID3\x03\0\0\0\0\x02\x01', 'latin1')
  const frame = Buffer.alloc(417)
  frame.set([0xff, 0xfb, 0x90, 0x00])
  return Buffer.concat([title, Buffer.alloc(257), ...Array.from({ length: frames }, () => frame)])
}

export function mp4(options: {
  seconds: number
  width: number
  height: number
  isRotated?: boolean
  /** Bytes of sound and image, which phones write before knowing the rest. */
  mediaSize?: number
}): Buffer {
  const { seconds, width, height, isRotated = false, mediaSize = 100 } = options
  const movie = Buffer.alloc(100)
  movie.writeUInt32BE(1000, 12)
  movie.writeUInt32BE(seconds * 1000, 16)
  const track = Buffer.alloc(84)
  const [a, b, c, d] = isRotated ? [0, 1, -1, 0] : [1, 0, 0, 1]
  track.writeInt32BE(a * 65536, 40)
  track.writeInt32BE(b * 65536, 44)
  track.writeInt32BE(c * 65536, 52)
  track.writeInt32BE(d * 65536, 56)
  track.writeUInt32BE(width * 65536, 76)
  track.writeUInt32BE(height * 65536, 80)
  const sound = Buffer.alloc(84)
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isommp42', 'latin1')),
    box('mdat', Buffer.alloc(mediaSize)),
    box(
      'moov',
      box('mvhd', movie),
      box('trak', box('tkhd', sound)),
      box('trak', box('tkhd', track))
    )
  ])
}

function box(type: string, ...contents: Buffer[]): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(contents.reduce((size, { length }) => size + length, 8))
  header.write(type, 4)
  return Buffer.concat([header, ...contents])
}

export function wav(seconds: number): Buffer {
  const byteRate = 8000
  const header = Buffer.alloc(44)
  header.write('RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0', 'latin1')
  header.writeUInt32LE(byteRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.write('data', 36)
  header.writeUInt32LE(seconds * byteRate, 40)
  return Buffer.concat([header, Buffer.alloc(seconds * byteRate)])
}
