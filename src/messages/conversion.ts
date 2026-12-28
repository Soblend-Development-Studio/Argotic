import type { Converter, ConvertibleFile } from '../media/converter.ts'
import type { Media } from '../media/media.ts'
import { probeFile } from '../media/probe/probe.ts'
import { isMediaFile, type MediaSource } from '../media/source.ts'
import { signSticker } from '../media/sticker-file.ts'
import type {
  OutgoingAudio,
  OutgoingContent,
  OutgoingImage,
  OutgoingSticker,
  OutgoingVideo
} from './outgoing.ts'

const STICKER_SIZE = 512
const WEBP = 'image/webp'
const VOICE = 'audio/ogg; codecs=opus'
/** A larger image is sent without a thumbnail, so as not to have all of it in memory. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024

export interface Conversion {
  media: Media
  /** Undefined if the application did not choose any. */
  converter: Converter | undefined
}

/** Leaves the files of a message as WhatsApp expects them, if there is something to do it with. */
export async function convertFiles(
  content: OutgoingContent,
  conversion: Conversion
): Promise<OutgoingContent> {
  if (typeof content === 'string') return content
  if ('sticker' in content) return convertSticker(content, conversion)
  if ('audio' in content) return convertVoice(content, conversion)
  if ('image' in content || 'video' in content) return addThumbnail(content, conversion)
  return content
}

async function convertSticker(
  content: OutgoingSticker,
  { media, converter }: Conversion
): Promise<OutgoingSticker> {
  const { sticker: source, fit, shape, pack, author, emojis } = content
  const isSigned = pack !== undefined || author !== undefined || emojis !== undefined
  if (isMediaFile(source) || (!converter && !isSigned)) return content
  const file = await media.load(source)
  const isReady = !converter || (!fit && !shape && isSticker(file))
  const sticker = isReady ? file : await converter.sticker(file, { fit, shape })
  const canSign = isSigned && probeFile(sticker).mimeType === WEBP
  return { ...content, sticker: canSign ? signSticker(sticker, { pack, author, emojis }) : sticker }
}

async function convertVoice(
  content: OutgoingAudio,
  { media, converter }: Conversion
): Promise<OutgoingAudio> {
  const { audio: source, voice } = content
  if (!voice || !converter || isMediaFile(source)) return content
  const file = await media.load(source)
  if (probeFile(file).mimeType === VOICE) return { ...content, audio: file }
  const audio = await converter.voice(file)
  return audio ? { ...content, audio, mimeType: undefined } : { ...content, audio: file }
}

async function addThumbnail(
  content: OutgoingImage | OutgoingVideo,
  { media, converter }: Conversion
): Promise<OutgoingImage | OutgoingVideo> {
  if (!converter || content.thumbnail || content.viewOnce) return content
  if ('video' in content) {
    const { video } = content
    // The rest are read only once, and it is to send them.
    if (!isReadable(video)) return content
    return { ...content, thumbnail: await tryThumbnail(converter, video, 'video') }
  }
  const { image } = content
  if (isMediaFile(image)) return content
  if (isReadable(image)) {
    return { ...content, thumbnail: await tryThumbnail(converter, image, 'image') }
  }
  const { start, whole } = await media.peek(image, MAX_IMAGE_BYTES)
  if (!start) return { ...content, image: whole }
  return { ...content, image: start, thumbnail: await tryThumbnail(converter, start, 'image') }
}

function isReadable(source: MediaSource): source is ConvertibleFile {
  return source instanceof Uint8Array || 'path' in source
}

/** The message is worth more than its thumbnail. */
async function tryThumbnail(
  converter: Converter,
  file: ConvertibleFile,
  kind: 'image' | 'video'
): Promise<Uint8Array | undefined> {
  try {
    return await converter.thumbnail(file, kind)
  } catch {
    return undefined
  }
}

function isSticker(file: Uint8Array): boolean {
  const { mimeType, details } = probeFile(file)
  return mimeType === WEBP && details.width === STICKER_SIZE && details.height === STICKER_SIZE
}
