import { STATUS_JID, toJid, userOf } from '../binary/jid.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import type { proto } from '../proto/index.ts'
import type { WireNames } from './addressing.ts'
import { composeMedia, withFile, type SentFile } from './attachments.ts'
import type { Message, MessageRef } from './message.ts'
import type {
  AlbumItem,
  OutgoingContacts,
  OutgoingContent,
  OutgoingEvent,
  OutgoingForward,
  OutgoingGroupInvite,
  OutgoingLocation,
  OutgoingMedia,
  OutgoingPoll,
  OutgoingText,
  SendOptions
} from './outgoing.ts'
import { contextOf, unwrap, withContext, withoutContext } from './structure.ts'

const MIN_POLL_OPTIONS = 2
const MAX_POLL_OPTIONS = 12
const SECRET_SIZE = 32
const FREQUENTLY_FORWARDED = 127
const STATUS_BACKGROUND = '#128C7E'
const WHITE = 0xffffffff

export interface ComposeContext {
  names: WireNames
  chat: string
  options: SendOptions
  /** The file of the message, already in the servers. */
  file?: SentFile
}

/** Turns what the application wants to say into a message of the protocol. */
export function compose(content: OutgoingContent, context: ComposeContext): proto.Message {
  const message = composeContent(typeof content === 'string' ? { text: content } : content, context)
  return withContext(message, optionsContext(context))
}

/** What goes before the files of an album, so that phones know how many to expect. */
export function composeAlbum(items: readonly AlbumItem[], context: ComposeContext): proto.Message {
  const expectedImageCount = items.filter(item => 'image' in item).length
  const expectedVideoCount = items.length - expectedImageCount
  const album = { albumMessage: { expectedImageCount, expectedVideoCount } }
  return withContext(album, optionsContext(context))
}

function composeContent(
  content: Exclude<OutgoingContent, string>,
  context: ComposeContext
): proto.Message {
  if (isMedia(content)) return composeMedia(content, context)
  if ('text' in content) return composeText(content, context)
  if ('location' in content) return composeLocation(content)
  if ('contacts' in content) return composeContacts(content)
  if ('poll' in content) return composePoll(content)
  if ('event' in content) return composeEvent(content)
  if ('invite' in content) return composeInvite(content)
  if ('forward' in content) return composeForward(content, context)
  if ('raw' in content) return content.raw
  throw new ArgoticError('INVALID_ARGUMENT', 'The message has no content that can be sent')
}

function isMedia(content: Exclude<OutgoingContent, string>): content is OutgoingMedia {
  return (
    'image' in content ||
    'video' in content ||
    'audio' in content ||
    'document' in content ||
    'sticker' in content
  )
}

function composeText(
  { text, mentions = [], preview, background }: OutgoingText,
  { names, chat }: ComposeContext
): proto.Message {
  const isStatus = chat === STATUS_JID
  if (mentions.length === 0 && !preview && !isStatus) return { conversation: text }
  const renamed = names.renameMentions(chat, text, mentions.map(toJid))
  return {
    extendedTextMessage: {
      text: renamed.text,
      ...(isStatus && { textArgb: WHITE, backgroundArgb: opaque(background) }),
      ...(preview && {
        matchedText: preview.url,
        title: preview.title,
        description: preview.description,
        jpegThumbnail: preview.thumbnail
      }),
      ...(mentions.length > 0 && { contextInfo: { mentionedJid: renamed.mentionedJid } })
    }
  }
}

function opaque(colour = STATUS_BACKGROUND): number {
  if (!/^#[\da-f]{6}$/i.test(colour)) {
    throw new ArgoticError('INVALID_ARGUMENT', `"${colour}" is not a colour such as #128C7E`)
  }
  return parseInt(`ff${colour.slice(1)}`, 16)
}

function composeLocation({ location }: OutgoingLocation): proto.Message {
  const { latitude, longitude, name, address, url } = location
  return {
    locationMessage: {
      degreesLatitude: latitude,
      degreesLongitude: longitude,
      name,
      address,
      url
    }
  }
}

function composeContacts({ contacts }: OutgoingContacts): proto.Message {
  const cards = contacts.map(contact => ({
    displayName: contact.name,
    vcard: composeVcard(contact)
  }))
  if (cards.length === 0) {
    throw new ArgoticError('INVALID_ARGUMENT', 'There must be at least one contact')
  }
  return cards.length === 1
    ? { contactMessage: cards[0] }
    : { contactsArrayMessage: { displayName: `${cards.length} contacts`, contacts: cards } }
}

function composeVcard({ name, phone, organization }: OutgoingContacts['contacts'][number]): string {
  const escaped = escapeVcard(name)
  const digits = userOf(toJid(phone))
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:;${escaped};;;`,
    `FN:${escaped}`,
    ...(organization ? [`ORG:${escapeVcard(organization)};`] : []),
    `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
    'END:VCARD'
  ].join('\n')
}

function escapeVcard(text: string): string {
  return text.replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n')
}

function composePoll({ poll }: OutgoingPoll): proto.Message {
  const { question, options, selectable = 1 } = poll
  const unique = new Set(options)
  if (unique.size !== options.length || unique.size < MIN_POLL_OPTIONS) {
    throw new ArgoticError('INVALID_ARGUMENT', 'A poll needs at least two different options')
  }
  if (options.length > MAX_POLL_OPTIONS || selectable < 0 || selectable > options.length) {
    throw new ArgoticError(
      'INVALID_ARGUMENT',
      `A poll allows up to ${MAX_POLL_OPTIONS} options, and choosing no more than there are`
    )
  }
  const creation: proto.Message.PollCreationMessage = {
    name: question,
    options: options.map(optionName => ({ optionName })),
    selectableOptionsCount: selectable
  }
  return {
    ...(selectable === 1 ? { pollCreationMessageV3: creation } : { pollCreationMessage: creation }),
    messageContextInfo: { messageSecret: randomBytes(SECRET_SIZE) }
  }
}

function composeEvent({ event }: OutgoingEvent): proto.Message {
  const { name, description, startsAt, endsAt, location } = event
  return {
    eventMessage: {
      name,
      description,
      startTime: toSeconds(startsAt),
      endTime: endsAt && toSeconds(endsAt),
      location: location && {
        degreesLatitude: location.latitude,
        degreesLongitude: location.longitude,
        name: location.name
      }
    },
    messageContextInfo: { messageSecret: randomBytes(SECRET_SIZE) }
  }
}

function composeInvite({ invite }: OutgoingGroupInvite): proto.Message {
  const { group, name, code, expiresAt, caption } = invite
  return {
    groupInviteMessage: {
      groupJid: group,
      groupName: name,
      inviteCode: code,
      inviteExpiration: toSeconds(expiresAt),
      caption
    }
  }
}

/** The same content without what tied it to the conversation it comes from. */
function composeForward({ forward }: OutgoingForward, { file }: ComposeContext): proto.Message {
  const { message } = unwrap(forward.raw)
  const score = contextOf(message)?.forwardingScore ?? 0
  const copy = withContext(withoutContext(message), {
    isForwarded: true,
    forwardingScore: Math.min(score + 1, FREQUENTLY_FORWARDED)
  })
  return file ? withFile(copy, file) : copy
}

function optionsContext(context: ComposeContext): proto.ContextInfo | undefined {
  const { quote, expiresIn } = context.options
  if (!quote && !expiresIn) return undefined
  return {
    ...(quote && quoteContext(quote, context)),
    ...(expiresIn && { expiration: expiresIn })
  }
}

function quoteContext(quote: MessageRef, context: ComposeContext): proto.ContextInfo {
  const { names, chat } = context
  const author = quote.sender?.jid
  const { raw } = quote as Partial<Message>
  return {
    stanzaId: quote.id,
    participant: author && names.nameIn(chat, author),
    quotedMessage: raw ? withoutContext(unwrap(raw).message) : { conversation: '' },
    // Only when the answer goes to another chat, for example in private to somebody in a group.
    ...(quote.chat !== chat && { remoteJid: quote.chat })
  }
}

function toSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000)
}
