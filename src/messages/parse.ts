import { asBuffer } from '../bytes.ts'
import { remoteFile, type FileReference, type MediaFile, type MediaKind } from '../media/file.ts'
import type { Int64, proto } from '../proto/index.ts'
import type { ContactCard, MessageContent } from './content.ts'
import { contentKey, contextOf, unwrap } from './structure.ts'

export interface ParsedMessage {
  content: MessageContent
  /** What a person would read: the text, or the caption of the media. */
  text: string | undefined
  context: proto.ContextInfo | undefined
}

export function parseMessage(raw: proto.Message): ParsedMessage {
  const { message, viewOnce } = unwrap(raw)
  if (message.conversation !== undefined) {
    const { conversation: text } = message
    return { content: { type: 'text', text, link: undefined }, text, context: undefined }
  }
  const kind = contentKey(message)
  if (!kind) {
    return { content: { type: 'unsupported', kind: 'empty' }, text: undefined, context: undefined }
  }
  const content = parseContent(kind, message, viewOnce)
  return { content, text: textOfContent(content), context: contextOf(message) }
}

function textOfContent(content: MessageContent): string | undefined {
  switch (content.type) {
    case 'text':
      return content.text
    case 'document':
    case 'groupInvite':
    case 'image':
    case 'video':
      return content.caption
    case 'choice':
      return content.label
    default:
      return undefined
  }
}

function parseContent(kind: string, message: proto.Message, wrapped: boolean): MessageContent {
  switch (kind) {
    case 'extendedTextMessage':
      return parseText(message.extendedTextMessage!)
    case 'imageMessage': {
      const { caption, width, height, viewOnce, jpegThumbnail } = message.imageMessage!
      return {
        type: 'image',
        caption,
        width,
        height,
        viewOnce: wrapped || viewOnce === true,
        thumbnail: optionalBuffer(jpegThumbnail),
        file: parseFile('image', message.imageMessage!)
      }
    }
    case 'videoMessage':
    case 'ptvMessage':
      return parseVideo((message.videoMessage ?? message.ptvMessage)!, kind, wrapped)
    case 'audioMessage': {
      const { ptt, seconds, waveform, viewOnce } = message.audioMessage!
      return {
        type: 'audio',
        voice: ptt === true,
        seconds,
        waveform: optionalBuffer(waveform),
        viewOnce: wrapped || viewOnce === true,
        file: parseFile('audio', message.audioMessage!)
      }
    }
    case 'documentMessage': {
      const { fileName, title, caption, pageCount, jpegThumbnail } = message.documentMessage!
      return {
        type: 'document',
        fileName: fileName ?? title,
        caption,
        pages: pageCount,
        thumbnail: optionalBuffer(jpegThumbnail),
        file: parseFile('document', message.documentMessage!)
      }
    }
    case 'stickerMessage': {
      const { isAnimated, isLottie } = message.stickerMessage!
      return {
        type: 'sticker',
        animated: isAnimated === true || isLottie === true,
        file: parseFile('sticker', message.stickerMessage!)
      }
    }
    case 'locationMessage':
      return parseLocation(message.locationMessage!, message.locationMessage!.isLive === true)
    case 'liveLocationMessage':
      return parseLocation(message.liveLocationMessage!, true)
    case 'contactMessage':
      return { type: 'contacts', contacts: [parseContact(message.contactMessage!)] }
    case 'contactsArrayMessage':
      return {
        type: 'contacts',
        contacts: (message.contactsArrayMessage!.contacts ?? []).map(parseContact)
      }
    case 'eventMessage':
      return parseEvent(message.eventMessage!)
    case 'albumMessage': {
      const { expectedImageCount: images = 0, expectedVideoCount: videos = 0 } =
        message.albumMessage!
      return { type: 'album', images, videos }
    }
    case 'groupInviteMessage': {
      const { groupJid, groupName, inviteCode, inviteExpiration, caption } =
        message.groupInviteMessage!
      return {
        type: 'groupInvite',
        group: groupJid ?? '',
        name: groupName,
        code: inviteCode ?? '',
        expiresAt: dateFromSeconds(inviteExpiration),
        caption
      }
    }
    default:
      return parsePoll(message) ?? parseChoice(message) ?? { type: 'unsupported', kind }
  }
}

function parseText(message: proto.Message.ExtendedTextMessage): MessageContent {
  const { text = '', title, matchedText, description } = message
  const link = title && matchedText ? { url: matchedText, title, description } : undefined
  return { type: 'text', text, link }
}

function parseVideo(
  message: proto.Message.VideoMessage,
  kind: string,
  wrapped: boolean
): MessageContent {
  return {
    type: 'video',
    caption: message.caption,
    width: message.width,
    height: message.height,
    seconds: message.seconds,
    gif: message.gifPlayback === true,
    note: kind === 'ptvMessage',
    viewOnce: wrapped || message.viewOnce === true,
    thumbnail: optionalBuffer(message.jpegThumbnail),
    file: parseFile('video', message)
  }
}

function parseLocation(
  message: proto.Message.LocationMessage | proto.Message.LiveLocationMessage,
  live: boolean
): MessageContent {
  const { degreesLatitude = 0, degreesLongitude = 0 } = message
  const { name, address } = message as proto.Message.LocationMessage
  return {
    type: 'location',
    latitude: degreesLatitude,
    longitude: degreesLongitude,
    name,
    address,
    live
  }
}

function parseContact({ displayName, vcard = '' }: proto.Message.ContactMessage): ContactCard {
  const phones = [...vcard.matchAll(/^(?:\w+\.)?TEL([^:\r\n]*):(.*)$/gim)].map(
    ([, parameters, number]) => /waid=(\d+)/i.exec(parameters)?.[1] ?? number.replace(/\D/g, '')
  )
  const name = displayName ?? /^FN[^:\r\n]*:(.*)$/im.exec(vcard)?.[1].trim() ?? ''
  return { name, phones, vcard }
}

function parsePoll(message: proto.Message): MessageContent | undefined {
  const poll =
    message.pollCreationMessage ??
    message.pollCreationMessageV2 ??
    message.pollCreationMessageV3 ??
    message.pollCreationMessageV5 ??
    message.pollCreationMessageV6
  if (!poll) return undefined
  return {
    type: 'poll',
    question: poll.name ?? '',
    options: (poll.options ?? []).map(({ optionName }) => optionName ?? ''),
    selectable: poll.selectableOptionsCount ?? 0
  }
}

function parseEvent(message: proto.Message.EventMessage): MessageContent {
  const { name = '', description, startTime, endTime, location, joinLink, isCanceled } = message
  return {
    type: 'event',
    name,
    description,
    startsAt: dateFromSeconds(startTime),
    endsAt: dateFromSeconds(endTime),
    location: location && {
      latitude: location.degreesLatitude ?? 0,
      longitude: location.degreesLongitude ?? 0,
      name: location.name
    },
    joinLink,
    cancelled: isCanceled === true
  }
}

function parseChoice(message: proto.Message): MessageContent | undefined {
  const {
    buttonsResponseMessage: button,
    listResponseMessage: list,
    templateButtonReplyMessage: template,
    interactiveResponseMessage: interactive
  } = message
  if (button) {
    const { selectedButtonId = '', selectedDisplayText } = button
    return { type: 'choice', id: selectedButtonId, label: selectedDisplayText }
  }
  if (list) {
    return { type: 'choice', id: list.singleSelectReply?.selectedRowId ?? '', label: list.title }
  }
  if (template) {
    const { selectedId = '', selectedDisplayText } = template
    return { type: 'choice', id: selectedId, label: selectedDisplayText }
  }
  const flow = interactive?.nativeFlowResponseMessage
  if (!flow) return undefined
  return { type: 'choice', id: flowAnswerId(flow), label: interactive?.body?.text }
}

function flowAnswerId(
  flow: proto.Message.InteractiveResponseMessage.NativeFlowResponseMessage
): string {
  try {
    const { id } = JSON.parse(flow.paramsJson ?? '{}') as { id?: unknown }
    if (typeof id === 'string') return id
  } catch {
    // The parameters are written by a business and may be anything.
  }
  return flow.name ?? ''
}

function parseFile(kind: MediaKind, message: FileReference & { mimetype?: string }): MediaFile {
  const { mimetype: mimeType = 'application/octet-stream' } = message
  return { ...remoteFile(kind, message), mimeType }
}

function optionalBuffer(bytes: Uint8Array | undefined): Buffer | undefined {
  return bytes && asBuffer(bytes)
}

function dateFromSeconds(seconds: Int64 | undefined): Date | undefined {
  return seconds ? new Date(Number(seconds) * 1000) : undefined
}
