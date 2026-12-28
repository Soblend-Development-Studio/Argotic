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
const STICKER_PIXELS = { width: STICKER_SIZE, height: STICKER_SIZE, channels: 4 } as const
const THUMBNAIL_SIZE = 100
/** Radius of the corners. */
const CORNERS = { circle: STICKER_SIZE / 2, rounded: 64, square: 0 }
/** WhatsApp does not show heavier stickers. */
const MAX_STICKER_BYTES = 100_000
const MAX_ANIMATED_STICKER_BYTES = 500_000
const QUALITIES = [80, 60, 40, 20, 5, 1]
/** What each quality usually weighs, compared with the previous one. */
const SHRINKAGE = 0.7
/** Every frame has its own transparency. Without losing anything it would be half of the sticker. */
const ANIMATED_ALPHA_QUALITY = 50
/** From 0 to 6. With 4, the default, it takes twice as long and weighs 5% less. */
const EFFORT = 2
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
    const shape = ['-t', String(MAX_STICKER_SECONDS), '-vf', `fps=12,${scale}`, '-an']
    // It is compressed again after this, so it can be done in the fastest way.
    const format = ['-c:v', 'libwebp', '-compression_level', '0', '-loop', '0']
    return ffmpeg?.convert(file, [...shape, ...format], 'webp')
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
  const { width, height } = STICKER_PIXELS
  const image = read(file, isAnimated)
    .resize({ width, height, fit, background: TRANSPARENT })
    .ensureAlpha()
  if (isAnimated) {
    if (shape !== 'square') {
      const input = Buffer.alloc(width * height * STICKER_PIXELS.channels, 255)
      cutCorners(input, CORNERS[shape])
      image.composite([{ input, raw: STICKER_PIXELS, tile: true, blend: 'dest-in' }])
    }
    return compress(image, MAX_ANIMATED_STICKER_BYTES, ANIMATED_ALPHA_QUALITY)
  }
  // Only here, because `sharp` cannot turn an animation, which already comes straight.
  const pixels = await image.rotate().raw().toBuffer()
  if (shape !== 'square') cutCorners(pixels, CORNERS[shape])
  return compress(sharp(pixels, { raw: STICKER_PIXELS }), MAX_STICKER_BYTES)
}

/** Lowers the quality until the image fits in the limit. */
async function compress(image: Sharp, limit: number, alphaQuality = 100): Promise<Buffer> {
  const last = QUALITIES.length - 1
  let step = 0
  for (;;) {
    const options = { quality: QUALITIES[step], alphaQuality, effort: EFFORT }
    const result = await image.clone().webp(options).toBuffer()
    if (result.length <= limit || step === last) return result
    // It can take seconds, so the ones that will not be enough are skipped.
    const missing = Math.log(limit / result.length) / Math.log(SHRINKAGE)
    step = Math.min(step + Math.ceil(missing), last)
  }
}

/** Makes transparent what is out of the corners of a sticker. */
function cutCorners(pixels: Buffer, radius: number): void {
  const middle = STICKER_SIZE / 2
  const straight = middle - radius
  const distances = Array.from({ length: STICKER_SIZE }, (_, index) =>
    Math.max(Math.abs(index + 0.5 - middle) - straight, 0)
  )
  let alpha = 3
  for (const dy of distances) {
    for (const dx of distances) {
      const inside = radius + 0.5 - Math.sqrt(dx * dx + dy * dy)
      if (inside < 1) pixels[alpha] *= Math.max(inside, 0)
      alpha += STICKER_PIXELS.channels
    }
  }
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
