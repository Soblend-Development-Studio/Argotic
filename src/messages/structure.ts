import type { proto } from '../proto/index.ts'

/** Fields of a message that only contain another message. */
const WRAPPERS: ReadonlySet<string> = new Set([
  'associatedChildMessage',
  'audioStickerMessage',
  'botForwardedMessage',
  'botInvokeMessage',
  'botTaskMessage',
  'documentWithCaptionMessage',
  'editedMessage',
  'ephemeralMessage',
  'groupMentionedMessage',
  'groupStatusMentionMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'limitSharingMessage',
  'lottieStickerMessage',
  'pollCreationMessageV4',
  'questionMessage',
  'questionReplyMessage',
  'spoilerMessage',
  'statusAddYours',
  'statusMentionMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension'
])

const VIEW_ONCE = /^viewOnceMessage/

export interface Unwrapped {
  message: proto.Message
  viewOnce: boolean
}

/** Reaches the message with the actual content, inside however many wrappers. */
export function unwrap(outermost: proto.Message): Unwrapped {
  let message = outermost
  let viewOnce = false
  for (;;) {
    const wrapper = wrapperIn(message)
    if (!wrapper) return { message, viewOnce }
    viewOnce ||= VIEW_ONCE.test(wrapper.name)
    message = wrapper.message
  }
}

function wrapperIn(message: proto.Message): { name: string; message: proto.Message } | undefined {
  for (const name in message) {
    if (!WRAPPERS.has(name)) continue
    const inner = (message[name as keyof proto.Message] as proto.Message.FutureProofMessage).message
    if (inner) return { name, message: inner }
  }
  return undefined
}

/** Values of `associationType`. */
const IN_ALBUM = 1

/** The same content as a part of an album. */
export function inAlbum(message: proto.Message, album: proto.MessageKey): proto.Message {
  const messageAssociation = { associationType: IN_ALBUM, parentMessageKey: album }
  return {
    ...message,
    messageContextInfo: { ...message.messageContextInfo, messageAssociation }
  }
}

/** Id of the message that announced the album. */
export function albumOf(outermost: proto.Message): string | undefined {
  const { messageAssociation } =
    outermost.messageContextInfo ?? unwrap(outermost).message.messageContextInfo ?? {}
  if (messageAssociation?.associationType !== IN_ALBUM) return undefined
  return messageAssociation.parentMessageKey?.id
}

type ContentWithContext = { contextInfo?: proto.ContextInfo } | undefined

/** Fields that go along with the content of a message, whatever it is. */
const COMPANIONS: ReadonlySet<string> = new Set([
  'fastRatchetKeySenderKeyDistributionMessage',
  'messageContextInfo',
  'senderKeyDistributionMessage'
])

/** The field with the content of a message. Undefined if it only carries something else. */
export function contentKey(message: proto.Message): keyof proto.Message | undefined {
  for (const key in message) {
    if (!COMPANIONS.has(key)) return key as keyof proto.Message
  }
  return undefined
}

export function contextOf(message: proto.Message): proto.ContextInfo | undefined {
  const key = contentKey(message)
  return key && (message[key] as ContentWithContext)?.contextInfo
}

/** Adds to the context that the message already has. A plain text has nowhere to keep it. */
export function withContext(
  message: proto.Message,
  extra: proto.ContextInfo | undefined
): proto.Message {
  if (!extra) return message
  const { conversation: text, ...rest } = message
  if (text !== undefined) return { ...rest, extendedTextMessage: { text, contextInfo: extra } }
  const key = contentKey(message)
  if (!key) return message
  const content = message[key] as ContentWithContext
  return { ...message, [key]: { ...content, contextInfo: { ...content?.contextInfo, ...extra } } }
}

/** The same media with another caption, or undefined if the message is of a kind that has none. */
export function withCaption(
  original: proto.Message,
  written: proto.Message
): proto.Message | undefined {
  const { message } = unwrap(original)
  const kind = contentKey(message)
  if (kind !== 'imageMessage' && kind !== 'videoMessage' && kind !== 'documentMessage') {
    return undefined
  }
  const caption = written.conversation ?? written.extendedTextMessage?.text
  return withContext(
    { [kind]: { ...message[kind], caption } },
    written.extendedTextMessage?.contextInfo
  )
}

/** Only the content, without what tied it to the conversation it comes from. */
export function withoutContext(message: proto.Message): proto.Message {
  const key = contentKey(message)
  if (!key) return {}
  const content = message[key]
  return { [key]: typeof content === 'object' ? { ...content, contextInfo: undefined } : content }
}
