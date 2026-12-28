import type { Converter } from '../media/converter.ts'
import type { Media } from '../media/media.ts'
import { probeFile } from '../media/probe/probe.ts'
import { isLocal } from '../media/source.ts'
import { signSticker } from '../media/sticker-file.ts'
import { isStyled, type Attachment } from './attachments.ts'

const STICKER_SIZE = 512
const WEBP = 'image/webp'
const VOICE = 'audio/ogg; codecs=opus'

export interface Conversion {
  media: Media
  /** Undefined if the application did not choose any. */
  converter: Converter | undefined
}

/** Leaves a file as WhatsApp expects it, if there is something to do it with. */
export async function convertFile(
  attachment: Attachment,
  conversion: Conversion
): Promise<Attachment> {
  if (attachment.kind === 'sticker') return convertSticker(attachment, conversion)
  if (attachment.voice) return convertVoice(attachment, conversion)
  return attachment
}

async function convertSticker(
  attachment: Attachment,
  { media, converter }: Conversion
): Promise<Attachment> {
  const { fit, shape, ...credits } = attachment.style ?? {}
  const isSigned = isStyled(credits)
  if (!converter && !isSigned) return attachment
  const file = await media.load(attachment.source)
  const isReady = !converter || (!fit && !shape && isSticker(file))
  const sticker = isReady ? file : await converter.sticker(file, { fit, shape })
  const canSign = isSigned && probeFile(sticker).mimeType === WEBP
  return { ...attachment, source: canSign ? signSticker(sticker, credits) : sticker }
}

async function convertVoice(
  attachment: Attachment,
  { media, converter }: Conversion
): Promise<Attachment> {
  if (!converter) return attachment
  const file = await media.load(attachment.source)
  const isReady = probeFile(file).mimeType === VOICE
  const voice = isReady ? undefined : await converter.voice(file)
  if (!voice) return { ...attachment, source: file }
  return { ...attachment, source: voice, mimeType: undefined }
}

/** Undefined if the message brings its own, or if there is no way to make it. */
export async function drawThumbnail(
  { kind, source, hasThumbnail, viewOnce }: Attachment,
  converter: Converter | undefined
): Promise<Uint8Array | undefined> {
  const isPicture = kind === 'image' || kind === 'video'
  if (!converter || !isPicture || hasThumbnail || viewOnce || !isLocal(source)) return undefined
  try {
    return await converter.thumbnail(source, kind)
  } catch {
    // The message is worth more than its thumbnail.
    return undefined
  }
}

function isSticker(file: Uint8Array): boolean {
  const { mimeType, details } = probeFile(file)
  return mimeType === WEBP && details.width === STICKER_SIZE && details.height === STICKER_SIZE
}
