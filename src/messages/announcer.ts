import { STATUS_JID, isBroadcast, isGroup, isNewsletter, toUserJid } from '../binary/jid.ts'
import { BoundedMap } from '../bounded-map.ts'
import { sha256 } from '../crypto/primitives.ts'
import {
  EventResponseMessage,
  Message as MessageProto,
  PollVoteMessage,
  ReactionMessage,
  decode,
  type Int64,
  type proto
} from '../proto/index.ts'
import type { Emit, EventAnswer, MessagingEvents, UndecryptableMessage } from './events.ts'
import type { Link } from './link.ts'
import { Message, QuotedMessage, type MessageActions, type MessageRef } from './message.ts'
import { isOwn, type Origin } from './origin.ts'
import { parseMessage } from './parse.ts'
import { personOf, publicJid } from './person.ts'
import type { SealedBySecret, SecretOwner, SecretUse, SecretVault } from './secrets.ts'
import { albumOf, contentKey, contextOf, unwrap } from './structure.ts'
import { EventAnswerType, PinType, ProtocolType } from './traits.ts'

/** Edits that travel encrypted with the secret of the message that they change. */
const SECRET_EDITS: Record<number, SecretUse | undefined> = { 1: 'Event Edit', 2: 'Message Edit' }
const EVENT_ANSWERS = Object.keys(EventAnswerType) as EventAnswer[]

/** Messages between applications, which nobody sees in the chat. */
const SILENT: ReadonlySet<string> = new Set([
  'keepInChatMessage',
  'secretEncryptedMessage',
  'stickerSyncRmrMessage'
])

/** Messages that are remembered, not to announce them twice. */
const MAX_RECENT = 1024

/** How a message arrived. */
export interface Arrival {
  id: string
  origin: Origin
  /** Milliseconds. */
  timestamp: number
  /** Name that the sender chose. */
  name?: string
  serverId?: number
}

export interface AnnouncerHost {
  emit: Emit<MessagingEvents>
  /** Another device of this account sends something for this one that is not part of any chat. */
  onPeerMessage(message: proto.Message.ProtocolMessage, arrival: Arrival): void
}

/** Something that refers to a message sent before. */
interface Change {
  key: proto.MessageKey | undefined
  secret?: { use: SecretUse; sealed: SealedBySecret }
}

/** Turns messages that are already decrypted into what the application has to know. */
export class Announcer {
  private readonly link: Link
  private readonly vault: SecretVault
  private readonly actions: MessageActions
  private readonly host: AnnouncerHost
  private readonly recent = new BoundedMap<true>(MAX_RECENT)

  constructor(link: Link, vault: SecretVault, actions: MessageActions, host: AnnouncerHost) {
    this.link = link
    this.vault = vault
    this.actions = actions
    this.host = host
  }

  /** Loads what `announce` needs. */
  prepare(outermost: proto.Message, { origin }: Arrival): Promise<void> | undefined {
    const { message } = unwrap(outermost)
    const change = changeIn(message)
    const context = contextOf(message)
    const people: string[] = []
    if (change?.key?.participant) people.push(change.key.participant)
    if (context?.participant) people.push(context.participant)
    if (context?.mentionedJid) people.push(...context.mentionedJid)
    const { addresses } = this.link
    const names = people.length > 0 ? addresses.load(people) : undefined
    if (!change?.secret) return names
    const load = () => this.vault.load(this.ownerOf(change.key ?? {}, origin))
    return names ? names.then(load) : load()
  }

  /**
   * Whoever does not know if a message arrived sends it again with the same id, encrypted as a new
   * one. The messages that come together in a stanza have the same id too.
   */
  announce(messages: readonly proto.Message[], arrival: Arrival): void {
    const { id, origin } = arrival
    // In channels, what changes a post has its id.
    if (!isNewsletter(origin.chat)) {
      // A template would keep in memory the strings that it joins, besides the result.
      const key = [id, publicJid(this.link.addresses, origin.sender)].join(' ')
      if (this.recent.has(key)) return
      this.recent.set(key, true)
    }
    for (const message of messages) this.announceOne(message, arrival)
  }

  private announceOne(outermost: proto.Message, arrival: Arrival): void {
    const { message } = unwrap(outermost)
    const { protocolMessage, reactionMessage, pinInChatMessage } = message
    if (protocolMessage) {
      this.announceProtocol(protocolMessage, arrival)
    } else if (reactionMessage) {
      const { key = {}, text } = reactionMessage
      this.host.emit('reaction', { ...this.describe(key, arrival), emoji: text || undefined })
    } else if (pinInChatMessage) {
      const { key = {}, type } = pinInChatMessage
      this.host.emit('pin', { ...this.describe(key, arrival), pinned: type === PinType.Pin })
    } else if (changeIn(message)?.secret) {
      this.announceSecret(message, arrival)
    } else if (hasContent(message)) {
      this.host.emit(eventOf(arrival.origin.chat), this.build(outermost, arrival))
    }
  }

  announceFailure(arrival: Arrival, reason: UndecryptableMessage['reason']): void {
    const { id, origin, timestamp, name } = arrival
    const { addresses } = this.link
    this.host.emit('undecryptable', {
      id,
      chat: publicJid(addresses, origin.chat),
      sender: personOf(addresses, origin.sender, name),
      fromMe: origin.fromMe,
      timestamp: new Date(timestamp),
      reason
    })
  }

  build(raw: proto.Message, arrival: Arrival): Message {
    const { account, addresses } = this.link
    const { id, origin, timestamp, name, serverId } = arrival
    const { content, text, context } = parseMessage(raw)
    const mentions = context?.mentionedJid ?? []
    const chat = publicJid(addresses, origin.chat)
    return new Message(
      {
        id,
        chat,
        sender: personOf(addresses, origin.sender, name),
        fromMe: origin.fromMe,
        timestamp: new Date(timestamp),
        serverId,
        content,
        text,
        mentions: mentions.map(jid => publicJid(addresses, jid)),
        mentionsMe: mentions.some(jid => isOwn(jid, account)),
        quoted: context && this.buildQuoted(context, origin),
        forwarded: context?.isForwarded === true,
        expiresIn: context?.expiration || undefined,
        album: albumOf(raw),
        raw
      },
      this.actions
    )
  }

  private buildQuoted(context: proto.ContextInfo, origin: Origin): QuotedMessage | undefined {
    const { stanzaId: id, participant, quotedMessage: raw, remoteJid } = context
    if (!id || !raw) return undefined
    const { account, addresses } = this.link
    const author = participant ?? origin.chat
    const { content, text } = parseMessage(raw)
    return new QuotedMessage(
      {
        id,
        chat: publicJid(addresses, remoteJid || origin.chat),
        sender: personOf(addresses, author),
        fromMe: isOwn(author, account),
        content,
        text,
        raw
      },
      this.actions
    )
  }

  private announceProtocol(message: proto.Message.ProtocolMessage, arrival: Arrival): void {
    const { key, type = ProtocolType.Revoke, editedMessage, ephemeralExpiration } = message
    if (key && type === ProtocolType.Revoke) {
      this.host.emit('delete', this.describe(key, arrival))
    } else if (key && editedMessage && type === ProtocolType.MessageEdit) {
      this.announceEdit(key, editedMessage, arrival)
    } else if (type === ProtocolType.EphemeralSetting) {
      const { chat, sender, fromMe, timestamp } = this.describe({}, arrival)
      const seconds = ephemeralExpiration ?? 0
      this.host.emit('disappearingTimer', { chat, sender, fromMe, timestamp, seconds })
    } else if (arrival.origin.fromMe) {
      this.host.onPeerMessage(message, arrival)
    }
  }

  private announceEdit(key: proto.MessageKey, raw: proto.Message, arrival: Arrival): void {
    const { content, text } = parseMessage(raw)
    this.host.emit('edit', { ...this.describe(key, arrival), content, text, raw })
  }

  /** Without the original message there is no way to read these, and nothing to say about them. */
  private announceSecret(message: proto.Message, arrival: Arrival): void {
    const { key = {}, secret } = changeIn(message)!
    const { origin } = arrival
    const owner = this.ownerOf(key, origin)
    const plaintext = this.vault.open(owner, secret!.use, origin.sender, secret!.sealed)
    if (!plaintext) return
    switch (secret!.use) {
      case 'Poll Vote': {
        const { selectedOptions = [] } = decode(PollVoteMessage, plaintext)
        const chosen = new Set(selectedOptions.map(hash => Buffer.from(hash).toString('hex')))
        const { options } = this.vault.find(owner)!
        this.host.emit('pollVote', {
          ...this.describe(key, arrival),
          options: options.filter(option => chosen.has(sha256(option).toString('hex')))
        })
        break
      }
      case 'Event Response': {
        const answer = decode(EventResponseMessage, plaintext)
        const response = EVENT_ANSWERS.find(name => EventAnswerType[name] === answer.response)
        if (!response) break
        const extraGuests = answer.extraGuestCount ?? 0
        this.host.emit('eventResponse', { ...this.describe(key, arrival), response, extraGuests })
        break
      }
      case 'Enc Reaction': {
        const { text } = decode(ReactionMessage, plaintext)
        this.host.emit('reaction', { ...this.describe(key, arrival), emoji: text || undefined })
        break
      }
      default: {
        const { message: edited } = unwrap(decode(MessageProto, plaintext))
        this.announceEdit(key, edited.protocolMessage?.editedMessage ?? edited, arrival)
      }
    }
  }

  private describe(key: proto.MessageKey, { origin, timestamp, name }: Arrival) {
    const { addresses } = this.link
    const chat = publicJid(addresses, origin.chat)
    const { sender, fromMe } = this.authorOf(key, origin)
    const target: MessageRef = {
      id: key.id ?? '',
      chat,
      fromMe,
      sender: { jid: publicJid(addresses, sender) }
    }
    return {
      chat,
      target,
      sender: personOf(addresses, origin.sender, name),
      fromMe: origin.fromMe,
      timestamp: new Date(timestamp)
    }
  }

  /** `fromMe` in a key is relative to whoever wrote it, which may be somebody else. */
  private authorOf(key: proto.MessageKey, origin: Origin): { sender: string; fromMe: boolean } {
    const { account } = this.link
    if (key.fromMe) return origin
    if (isGroup(origin.chat) || isBroadcast(origin.chat)) {
      const sender = toUserJid(key.participant ?? origin.sender)
      return { sender, fromMe: isOwn(sender, account) }
    }
    return origin.fromMe
      ? { sender: origin.chat, fromMe: false }
      : { sender: toUserJid(account.jid), fromMe: true }
  }

  private ownerOf(key: proto.MessageKey, origin: Origin): SecretOwner {
    return { chat: origin.chat, author: this.authorOf(key, origin).sender, id: key.id ?? '' }
  }
}

/** Whoever answers every message should not answer statuses and channels by mistake. */
function eventOf(chat: string): 'message' | 'post' | 'status' {
  if (chat === STATUS_JID) return 'status'
  return isNewsletter(chat) ? 'post' : 'message'
}

/** Whether a message is seen in the chat by itself, and not as a change to another one. */
export function hasContent(outermost: proto.Message): boolean {
  const { message } = unwrap(outermost)
  const kind = contentKey(message)
  return kind !== undefined && !SILENT.has(kind) && !changeIn(message)
}

function changeIn(message: proto.Message): Change | undefined {
  const {
    encEventResponseMessage,
    encReactionMessage,
    pinInChatMessage,
    pollUpdateMessage,
    protocolMessage,
    reactionMessage,
    secretEncryptedMessage
  } = message
  const plain = protocolMessage ?? reactionMessage ?? pinInChatMessage
  if (plain) return { key: plain.key }
  if (pollUpdateMessage) {
    const { pollCreationMessageKey: key, vote: sealed = {} } = pollUpdateMessage
    return { key, secret: { use: 'Poll Vote', sealed } }
  }
  if (encEventResponseMessage) {
    const { eventCreationMessageKey: key, ...sealed } = encEventResponseMessage
    return { key, secret: { use: 'Event Response', sealed } }
  }
  if (encReactionMessage) {
    const { targetMessageKey: key, ...sealed } = encReactionMessage
    return { key, secret: { use: 'Enc Reaction', sealed } }
  }
  if (secretEncryptedMessage) {
    const { targetMessageKey: key, secretEncType, ...sealed } = secretEncryptedMessage
    const use = SECRET_EDITS[secretEncType ?? 0]
    return use && { key, secret: { use, sealed } }
  }
  return undefined
}

/** A message as the phone keeps it, which is how old messages are shared between devices. */
export function readStoredMessage(
  info: proto.WebMessageInfo,
  link: Link
): { message: proto.Message; arrival: Arrival } | undefined {
  const { key, messageSecret, messageTimestamp, pushName: name, participant } = info
  let { message } = info
  if (!key?.id || !key.remoteJid || !message) return undefined
  if (messageSecret && !message.messageContextInfo?.messageSecret) {
    const messageContextInfo = { ...message.messageContextInfo, messageSecret }
    message = { ...message, messageContextInfo }
  }
  const { account } = link
  const own = account.lid ?? account.jid
  const sender = key.fromMe ? own : (key.participant ?? participant ?? key.remoteJid)
  const origin = { chat: key.remoteJid, sender, fromMe: key.fromMe === true }
  return { message, arrival: { id: key.id, origin, timestamp: toMillis(messageTimestamp), name } }
}

function toMillis(seconds: Int64 | undefined): number {
  return Number(seconds ?? 0) * 1000
}
