import { open } from 'node:fs/promises'
import sharp, { type Sharp } from 'sharp'
import { ArgoticError } from '../errors.ts'
import type { Converter, ConvertibleFile, StickerLook } from '../media/converter.ts'
import { formatOf } from '../media/probe/formats.ts'
import { Ffmpeg } from './ffmpeg.ts'

export type { Converter, ConvertibleFile, StickerLook } from '../media/converter.ts'

export interface SharpConverterOptions {
  /**
   * Path of FFmpeg, or `ffmpeg` if the system can find it. It is what makes stickers and thumbnails
   * from videos, and voice messages from other sounds.
   */
  ffmpeg?: string
}

const STICKER_SIZE = 512
const THUMBNAIL_SIZE = 100
const ROUNDED_CORNER = 64
/** WhatsApp does not show heavier stickers. */
const MAX_STICKER_BYTES = 100_000
const MAX_ANIMATED_STICKER_BYTES = 500_000
const QUALITIES = [80, 60, 40, 20, 5]
const MAX_STICKER_SECONDS = 6
const HEAD_SIZE = 64
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

/** Makes stickers, thumbnails and voice messages with `sharp`, which has to be installed. */
export function sharpConverter({ ffmpeg: command }: SharpConverterOptions = {}): Converter {
  const ffmpeg = command === undefined ? undefined : new Ffmpeg(command)

  /** One picture of a video, or a short part of it. */
  function readVideo(file: ConvertibleFile, moving: boolean): Promise<Buffer> | undefined {
    const scale = `scale=${STICKER_SIZE}:${STICKER_SIZE}:force_original_aspect_ratio=increase`
    if (!moving) return ffmpeg?.convert(file, ['-frames:v', '1'], 'png')
    const shape = ['-t', String(MAX_STICKER_SECONDS), '-vf', `fps=12,${scale}`]
    return ffmpeg?.convert(file, [...shape, '-an', '-c:v', 'libwebp', '-loop', '0'], 'webp')
  }

  return {
    async sticker(file, look) {
      const isVideo = (await typeOf(file)).startsWith('video/')
      const source = isVideo ? await readVideo(file, true) : file
      if (!source) {
        throw new ArgoticError('MEDIA_FAILED', 'Stickers from a video need the option "ffmpeg"')
      }
      return drawSticker(source, look)
    },

    async thumbnail(file, kind) {
      const source = kind === 'video' ? await readVideo(file, false) : file
      if (!source) return undefined
      return read(source)
        .rotate()
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside' })
        .flatten({ background: 'white' })
        .jpeg({ quality: 50 })
        .toBuffer()
    },

    async voice(file) {
      const codec = ['-c:a', 'libopus', '-b:a', '32k', '-application', 'voip']
      return ffmpeg?.convert(file, ['-vn', '-ac', '1', '-ar', '48000', ...codec], 'ogg')
    }
  }
}

async function drawSticker(
  file: ConvertibleFile,
  { fit = 'contain', shape = 'square' }: StickerLook
): Promise<Buffer> {
  const { pages = 1 } = await read(file, true).metadata()
  const isAnimated = pages > 1
  const size = { width: STICKER_SIZE, height: STICKER_SIZE }
  let image = read(file, isAnimated).resize({ ...size, fit, background: TRANSPARENT })
  // An animation already comes straight, and `sharp` cannot turn it.
  if (!isAnimated) image = image.rotate()
  if (shape !== 'square') {
    image = image.ensureAlpha().composite([{ input: outline(shape), tile: true, blend: 'dest-in' }])
  }
  const limit = isAnimated ? MAX_ANIMATED_STICKER_BYTES : MAX_STICKER_BYTES
  let sticker = Buffer.alloc(0)
  for (const quality of QUALITIES) {
    sticker = await image.clone().webp({ quality, effort: 4 }).toBuffer()
    if (sticker.length <= limit) return sticker
  }
  return sticker
}

function outline(shape: 'circle' | 'rounded'): Buffer {
  const radius = shape === 'circle' ? STICKER_SIZE / 2 : ROUNDED_CORNER
  const size = `width="${STICKER_SIZE}" height="${STICKER_SIZE}"`
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" ${size}><rect ${size} rx="${radius}"/></svg>`
  )
}

function read(file: ConvertibleFile, animated = false): Sharp {
  return sharp(file instanceof Uint8Array ? file : file.path, { animated })
}

async function typeOf(source: ConvertibleFile): Promise<string> {
  if (source instanceof Uint8Array) return formatOf(headOf(source))?.mimeType ?? ''
  const file = await open(source.path)
  try {
    const { buffer } = await file.read(Buffer.alloc(HEAD_SIZE), 0, HEAD_SIZE, 0)
    return formatOf(buffer)?.mimeType ?? ''
  } finally {
    await file.close()
  }
}

function headOf(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.subarray(0, HEAD_SIZE))
}
