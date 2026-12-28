import { toJid } from '../binary/jid.ts'
import { ArgoticError } from '../errors.ts'
import type { StickerLook } from '../media/converter.ts'
import {
  isEncrypted,
  reviveFile,
  type MediaFile,
  type MediaKind,
  type UploadedFile
} from '../media/file.ts'
import { isMediaFile, type MediaSource } from '../media/source.ts'
import type { StickerCredits } from '../media/sticker-file.ts'
import type { proto } from '../proto/index.ts'
import type { ComposeContext } from './compose.ts'
import type { Captioned, Illustrated, OutgoingContent, OutgoingMedia } from './outgoing.ts'
import { parseMessage } from './parse.ts'
import { contentKey } from './structure.ts'

/** The file that something to be sent carries, and what is wanted from it. */
export interface Attachment {
  kind: MediaKind
  source: MediaSource
  fileName?: string
  mimeType?: string
  voice?: boolean
  viewOnce?: boolean
  /** Whether the message brings its own. */
  hasThumbnail?: boolean
  /** How a sticker has to look and who made it. */
  style?: StickerCredits & StickerLook
}

/** A file in the servers. If this account did not upload it, there are details that are missing. */
export type SentFile = MediaFile & Partial<UploadedFile> & Illustrated

/** Undefined if there is no file, or if it is forwarded and can go as it is. */
export function attachmentIn(
  content: OutgoingContent,
  forChannel: boolean
): Attachment | undefined {
  if (typeof content === 'string') return undefined
  if ('sticker' in content) {
    const { sticker: source, fit, shape, pack, author, emojis } = content
    return { kind: 'sticker', source, style: { fit, shape, pack, author, emojis } }
  }
  if ('forward' in content) {
    const { content: forwarded } = parseMessage(content.forward.raw)
    if (!('file' in forwarded) || isUsable(forwarded.file, forChannel)) return undefined
    return { kind: forwarded.file.kind, source: forwarded.file }
  }
  if ('document' in content) {
    const { document: source, fileName, mimeType } = content
    return { kind: 'document', source, fileName, mimeType }
  }
  if ('audio' in content) {
    const { audio: source, mimeType, voice, viewOnce } = content
    return { kind: 'audio', source, mimeType, voice, viewOnce }
  }
  if (!('image' in content || 'video' in content)) return undefined
  const { mimeType, thumbnail, viewOnce } = content
  const file = { mimeType, viewOnce, hasThumbnail: thumbnail !== undefined }
  return 'image' in content
    ? { kind: 'image', source: content.image, ...file }
    : { kind: 'video', source: content.video, ...file }
}

/** The file of an attachment, if it can be sent as it is in the servers. */
export function readyFile(attachment: Attachment, forChannel: boolean): SentFile | undefined {
  const { kind, source, mimeType, style } = attachment
  if (!isMediaFile(source) || source.kind !== kind || isStyled(style)) return undefined
  const file: SentFile = reviveFile(source)
  if (!isUsable(file, forChannel)) return undefined
  return mimeType === undefined ? file : { ...file, mimeType }
}

/** Whether there is something to change in a sticker. */
export function isStyled(style: Attachment['style'] = {}): boolean {
  return Object.values(style).some(value => value !== undefined)
}

/** Channels need the name that the server gave to the file, and the other chats need encryption. */
function isUsable(file: SentFile, forChannel: boolean): boolean {
  return forChannel ? file.handle !== undefined : isEncrypted(file)
}

export function composeMedia(content: OutgoingMedia, context: ComposeContext): proto.Message {
  const { file } = context
  if (!file) throw new ArgoticError('MEDIA_FAILED', 'The file has not been uploaded')
  if ('sticker' in content) {
    const { width, height, animated = false } = file
    const looks = { width, height, isAnimated: content.animated ?? animated }
    return { stickerMessage: { ...fileFields(file), ...looks, stickerSentTs: Date.now() } }
  }
  const stored = fileFields(file)
  if ('audio' in content) {
    const { voice: ptt, seconds = file.seconds, viewOnce, waveform = file.waveform } = content
    const { sidecar: streamingSidecar } = file
    const shape = ptt ? { waveform } : {}
    return { audioMessage: { ...stored, ...shape, ptt, seconds, viewOnce, streamingSidecar } }
  }
  const caption = composeCaption(content, context)
  const jpegThumbnail = content.thumbnail ?? file.thumbnail
  if ('document' in content) {
    const fileName = content.fileName ?? file.name ?? 'file'
    const { pages: pageCount } = content
    return {
      documentMessage: {
        ...stored,
        ...caption,
        jpegThumbnail,
        fileName,
        title: fileName,
        pageCount
      }
    }
  }
  const { width = file.width, height = file.height, viewOnce } = content
  const picture = { ...stored, ...caption, jpegThumbnail, width, height, viewOnce }
  if ('image' in content) return { imageMessage: picture }
  const { seconds = file.seconds, gif: gifPlayback, note } = content
  const video = { ...picture, seconds, gifPlayback, streamingSidecar: file.sidecar }
  return note ? { ptvMessage: video } : { videoMessage: video }
}

/** The same message with its file in another place. */
export function withFile(message: proto.Message, file: SentFile): proto.Message {
  const key = contentKey(message)
  if (!key) return message
  const content = message[key] as object
  return { ...message, [key]: { ...content, ...fileFields(file), streamingSidecar: file.sidecar } }
}

function fileFields(file: SentFile) {
  const { mimeType: mimetype, size: fileLength, url, directPath, sha256: fileSha256 } = file
  const encryption = isEncrypted(file) && {
    mediaKey: file.key,
    fileEncSha256: file.encryptedSha256,
    mediaKeyTimestamp: Math.floor((file.uploadedAt ?? new Date()).getTime() / 1000)
  }
  return {
    mimetype,
    fileLength,
    url,
    directPath,
    fileSha256,
    mediaKey: undefined,
    fileEncSha256: undefined,
    mediaKeyTimestamp: undefined,
    ...encryption
  }
}

function composeCaption(
  { caption, mentions = [] }: Captioned,
  { names, chat }: ComposeContext
): Pick<proto.Message.ImageMessage, 'caption' | 'contextInfo'> {
  if (mentions.length === 0) return { caption }
  const { text, mentionedJid } = names.renameMentions(chat, caption ?? '', mentions.map(toJid))
  return { caption: text || undefined, contextInfo: { mentionedJid } }
}
