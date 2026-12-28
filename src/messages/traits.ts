import { node, type BinaryNode } from '../binary/node.ts'
import type { proto } from '../proto/index.ts'
import { unwrap } from './structure.ts'

export const ProtocolType = {
  Revoke: 0,
  EphemeralSetting: 3,
  HistorySync: 5,
  AppStateKeyShare: 6,
  AppStateKeyRequest: 7,
  MessageEdit: 14,
  PeerDataRequest: 16,
  PeerDataResponse: 17,
  LidMigration: 22
} as const

/** What a device can ask to the phone of the account. */
export const PeerRequest = { HistoryOnDemand: 3, MessageResend: 4 } as const

/** What is left on the phone of a chat after what it sent. */
export const Remainder = { More: 0, Nothing: 1, Withheld: 2 } as const

export const PinType = { Pin: 1, Unpin: 2 } as const

export const EventAnswerType = { going: 1, notGoing: 2, maybe: 3 } as const

// Values of the `edit` attribute.
const EDITED = '1'
const PINNED = '2'
const DELETED = '7'
const DELETED_BY_ADMIN = '8'

/** What the server is told about a message, because it cannot see the content. */
export interface MessageTraits {
  type: string
  mediaType: string | undefined
  edit: string | undefined
  /** Whether a device that cannot decrypt it should show nothing instead of a warning. */
  quiet: boolean
  meta: BinaryNode | undefined
}

const PLAIN_TEXT: MessageTraits = {
  type: 'text',
  mediaType: undefined,
  edit: undefined,
  quiet: false,
  meta: undefined
}

export function traitsOf(outermost: proto.Message): MessageTraits {
  if (outermost.conversation !== undefined) return PLAIN_TEXT
  const { message, viewOnce } = unwrap(outermost)
  const mediaType = mediaTypeOf(message)
  const type = typeOf(message, mediaType)
  const edit = editOf(message)
  return {
    type,
    mediaType,
    edit,
    quiet: edit !== undefined || type === 'reaction' || message.pollUpdateMessage !== undefined,
    meta: metaOf(type, message, viewOnce)
  }
}

export function isPoll(message: proto.Message): boolean {
  return (
    message.pollCreationMessage !== undefined ||
    message.pollCreationMessageV2 !== undefined ||
    message.pollCreationMessageV3 !== undefined ||
    message.pollCreationMessageV5 !== undefined ||
    message.pollCreationMessageV6 !== undefined
  )
}

function typeOf(message: proto.Message, mediaType: string | undefined): string {
  if (message.reactionMessage || message.encReactionMessage) return 'reaction'
  if (message.eventMessage || message.encEventResponseMessage) return 'event'
  if (isPoll(message) || message.pollUpdateMessage) return 'poll'
  return mediaType ? 'media' : 'text'
}

function mediaTypeOf(message: proto.Message): string | undefined {
  if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) return 'url'
  if (message.albumMessage) return 'collection'
  if (message.imageMessage) return 'image'
  if (message.stickerMessage) return 'sticker'
  if (message.documentMessage) return 'document'
  if (message.audioMessage) return message.audioMessage.ptt ? 'ptt' : 'audio'
  if (message.videoMessage) return message.videoMessage.gifPlayback ? 'gif' : 'video'
  if (message.ptvMessage) return 'ptv'
  if (message.contactMessage) return 'vcard'
  if (message.contactsArrayMessage) return 'contact_array'
  if (message.locationMessage) return message.locationMessage.isLive ? 'livelocation' : 'location'
  if (message.liveLocationMessage) return 'livelocation'
  if (message.listMessage) return 'list'
  if (message.listResponseMessage) return 'list_response'
  if (message.buttonsResponseMessage) return 'buttons_response'
  if (message.orderMessage) return 'order'
  if (message.productMessage) return 'product'
  if (message.interactiveResponseMessage) return 'native_flow_response'
  return undefined
}

function editOf(message: proto.Message): string | undefined {
  const { protocolMessage, reactionMessage, pinInChatMessage } = message
  if (protocolMessage?.key) {
    if (protocolMessage.type === ProtocolType.MessageEdit) return EDITED
    if ((protocolMessage.type ?? 0) !== ProtocolType.Revoke) return undefined
    return protocolMessage.key.fromMe ? DELETED : DELETED_BY_ADMIN
  }
  if (reactionMessage?.text === '') return DELETED
  return pinInChatMessage ? PINNED : undefined
}

function metaOf(type: string, message: proto.Message, wrapped: boolean): BinaryNode | undefined {
  if (type === 'poll') {
    return node('meta', { polltype: message.pollUpdateMessage ? 'vote' : 'creation' })
  }
  if (type === 'event') {
    return node('meta', { event_type: message.eventMessage ? 'creation' : 'response' })
  }
  const media = message.imageMessage ?? message.videoMessage ?? message.audioMessage
  return wrapped || media?.viewOnce ? node('meta', { view_once: 'true' }) : undefined
}
