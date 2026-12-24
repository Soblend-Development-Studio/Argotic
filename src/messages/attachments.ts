import { toJid } from '../binary/jid.ts'
import { ArgoticError } from '../errors.ts'
import {
  isEncrypted,
  reviveFile,
  type MediaFile,
  type MediaKind,
  type UploadedFile
} from '../media/file.ts'
import { isMediaFile, type MediaSource } from '../media/source.ts'
import type { proto } from '../proto/index.ts'
import type { ComposeContext } from './compose.ts'
import type { Captioned, OutgoingContent, OutgoingMedia } from './outgoing.ts'
import { parseMessage } from './parse.ts'
import { contentKey } from './structure.ts'

/** The file that something to be sent carries. */
export interface Attachment {
  kind: MediaKind
  source: MediaSource
  fileName?: string
  mimeType?: string
}

/** A file in the servers. If this account did not upload it, there are details that are missing. */
export type SentFile = MediaFile & Partial<UploadedFile>

/** Undefined if there is no file, or if it is forwarded and can go as it is. */
export function attachmentIn(
  content: OutgoingContent,
  forChannel: boolean
): Attachment | undefined {
  if (typeof content === 'string') return undefined
  if ('sticker' in content) return { kind: 'sticker', source: content.sticker }
  if ('forward' in content) {
    const { content: forwarded } = parseMessage(content.forward.raw)
    if (!('file' in forwarded) || isUsable(forwarded.file, forChannel)) return undefined
    return { kind: forwarded.file.kind, source: forwarded.file }
  }
  if ('document' in content) {
    const { document: source, fileName, mimeType } = content
    return { kind: 'document', source, fileName, mimeType }
  }
  if ('image' in content)
    return { kind: 'image', source: content.image, mimeType: content.mimeType }
  if ('video' in content)
    return { kind: 'video', source: content.video, mimeType: content.mimeType }
  if ('audio' in content)
    return { kind: 'audio', source: content.audio, mimeType: content.mimeType }
  return undefined
}

/** The file of an attachment, if it can be sent without uploading it again. */
export function readyFile(attachment: Attachment, forChannel: boolean): SentFile | undefined {
  const { kind, source } = attachment
  if (!isMediaFile(source) || source.kind !== kind) return undefined
  const file: SentFile = reviveFile(source)
  return isUsable(file, forChannel) ? file : undefined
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
  const stored = fileFields({ ...file, mimeType: content.mimeType ?? file.mimeType })
  if ('audio' in content) {
    const { voice: ptt, seconds = file.seconds, viewOnce, waveform = file.waveform } = content
    const { sidecar: streamingSidecar } = file
    const shape = ptt ? { waveform } : {}
    return { audioMessage: { ...stored, ...shape, ptt, seconds, viewOnce, streamingSidecar } }
  }
  const caption = composeCaption(content, context)
  const jpegThumbnail = content.thumbnail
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
