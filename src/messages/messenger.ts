import {
  isBroadcast,
  isGroup,
  isNewsletter,
  isPerson,
  isPhone,
  toJid,
  toUserJid
} from '../binary/jid.ts'
import { uint32 } from '../bytes.ts'
import { BoundedMap } from '../bounded-map.ts'
import { sha256 } from '../crypto/primitives.ts'
import { ArgoticError, MediaError } from '../errors.ts'
import { isEncrypted } from '../media/file.ts'
import type { Converter } from '../media/converter.ts'
import type { Media, TransferOptions } from '../media/media.ts'
import {
  EventResponseMessage,
  PollVoteMessage,
  ReactionMessage,
  WebMessageInfo,
  decode,
  encode,
  type proto
} from '../proto/index.ts'
import type { Records } from '../store/records.ts'
import type { WireNames } from './addressing.ts'
import { Announcer, readStoredMessage, type AnnouncerHost, type Arrival } from './announcer.ts'
import { attachmentIn, readyFile, type Attachment, type SentFile } from './attachments.ts'
import { compose, composeAlbum } from './compose.ts'
import { convertFiles } from './conversion.ts'
import type { Dispatcher } from './dispatcher.ts'
import type { EventAnswer, MessagingEvents } from './events.ts'
import { Inbox } from './inbox.ts'
import type { Link } from './link.ts'
import { Message, QuotedMessage, type MessageActions, type MessageRef } from './message.ts'
import { Outbox, createMessageId, type Delivery, type Roster } from './outbox.ts'
import type { AlbumItem, OutgoingContent, OutgoingText, SendOptions } from './outgoing.ts'
import { Receipts } from './receipts.ts'
import { Retries } from './retries.ts'
import { Reuploads } from './reuploads.ts'
import { SecretVault, type SecretOwner } from './secrets.ts'
import { SentLog } from './sent-log.ts'
import { inAlbum, withCaption } from './structure.ts'
import { EventAnswerType, PeerRequest, PinType, ProtocolType } from './traits.ts'
import { TrustTokens } from './trust-tokens.ts'

const ONE_DAY_S = 24 * 3600
const MAX_TIMERS = 1024
const MIN_ALBUM_ITEMS = 2
/** Messages with a key that are remembered, not to send them again from this process. */
const MAX_KEYS = 256

export interface MessengerHost extends AnnouncerHost {
  readonly names: WireNames
  readonly roster: Roster
  readonly media: Media
  readonly converter?: Converter
  readonly dispatcher: Dispatcher
  /** Whether others can see that this account has read their messages. */
  sharesReads(): Promise<boolean>
  /** Something failed that nobody was waiting for. */
  onError(cause: unknown): void
}

/** Sends and receives messages with a device, which may be a session or a simulated phone. */
export class Messenger implements MessageActions {
  readonly tokens: TrustTokens
  readonly outbox: Outbox
  readonly receipts: Receipts
  readonly inbox: Inbox
  readonly announcer: Announcer
  readonly vault: SecretVault
  readonly reuploads: Reuploads
  private readonly link: Link
  private readonly names: WireNames
  private readonly host: MessengerHost
  private readonly sentLog: SentLog
  /** Seconds that messages last in the private chats where they disappear. */
  private readonly timers: Records<number>
  private readonly keyed = new BoundedMap<Promise<Message>>(MAX_KEYS)

  constructor(link: Link, host: MessengerHost) {
    const { names, roster } = host
    const emit: AnnouncerHost['emit'] = (...event) => {
      this.learnTimer(event[1])
      host.emit(...event)
    }
    this.link = link
    this.host = host
    this.names = names
    this.timers = link.storage.records('chat-timer', MAX_TIMERS, {
      restore: bytes => bytes.readUInt32BE(),
      serialize: uint32
    })
    this.tokens = new TrustTokens(link)
    this.vault = new SecretVault(link)
    this.reuploads = new Reuploads(link)
    this.sentLog = new SentLog(link.storage)
    const { tokens, vault, sentLog } = this
    const onError = (cause: unknown) => host.onError(cause)
    this.outbox = new Outbox(link, { names, roster, sentLog, tokens, onError })
    const retries = new Retries(link, { outbox: this.outbox, roster, sentLog })
    this.receipts = new Receipts(link, names, retries, emit)
    this.announcer = new Announcer(link, vault, this, {
      emit,
      onPeerMessage: (message, arrival) => this.receiveFromPeer(message, arrival)
    })
    const { announcer, outbox, receipts } = this
    this.inbox = new Inbox(link, { announcer, names, outbox, receipts, retries, vault })
  }

  /** Reads what the previous process left. */
  async load(): Promise<void> {
    await Promise.all([this.sentLog.load(), this.tokens.load()])
  }

  async send(chat: string, content: OutgoingContent, options: SendOptions = {}): Promise<Message> {
    const { idempotencyKey: key } = options
    if (key === undefined) return this.write(chat, content, options)
    const id = options.id ?? createMessageId(sha256(`${toJid(chat)} ${key}`).subarray(0, 9))
    const known = this.keyed.get(id)
    if (known) return known
    const sending = this.write(chat, content, { ...options, id })
    this.keyed.set(id, sending)
    sending.catch(() => this.keyed.delete(id))
    return sending
  }

  private async write(
    chat: string,
    content: OutgoingContent,
    options: SendOptions
  ): Promise<Message> {
    const to = toJid(chat)
    await this.host.dispatcher.ready()
    const mentions =
      (typeof content === 'object' && 'mentions' in content && content.mentions) || []
    const author = options.quote?.sender?.jid
    const { ready, file } = await this.prepareFile(content, isNewsletter(to))
    await this.loadNames(to, author ? [...mentions, author] : mentions)
    const { expiresIn = await this.timerOf(to) } = options
    const context = { names: this.names, chat: to, options: { ...options, expiresIn }, file }
    return this.transmit(to, compose(ready, context), { ...options, handle: file?.handle })
  }

  async sendAlbum(
    chat: string,
    items: readonly AlbumItem[],
    options: SendOptions = {}
  ): Promise<Message[]> {
    const to = toJid(chat)
    if (items.length < MIN_ALBUM_ITEMS) {
      throw new ArgoticError('INVALID_ARGUMENT', 'An album needs at least two images or videos')
    }
    if (isNewsletter(to) || isBroadcast(to)) {
      throw new ArgoticError('INVALID_ARGUMENT', 'Albums only work with people and groups')
    }
    await this.host.dispatcher.ready()
    // Everything is uploaded before anything is sent, so that the album arrives whole or not at all.
    const files = await Promise.all(items.map(item => this.prepareFile(item, false)))
    const people = items.flatMap(({ mentions = [] }) => mentions)
    const author = options.quote?.sender?.jid
    await this.loadNames(to, author ? [...people, author] : people)
    const { expiresIn = await this.timerOf(to), idempotencyKey, id, ...others } = options
    const shared = { names: this.names, chat: to }
    const idOf = (part: string) =>
      idempotencyKey === undefined
        ? createMessageId()
        : createMessageId(sha256(`${to} ${idempotencyKey} ${part}`).subarray(0, 9))
    const albumId = id ?? idOf('album')
    const album = await this.keyOf({ id: albumId, chat: to, fromMe: true })
    const announced = this.transmit(
      to,
      composeAlbum(items, { ...shared, options: { ...options, expiresIn } }),
      { ...others, id: albumId }
    )
    const sent = files.map(({ ready, file }, index) => {
      const message = compose(ready, { ...shared, options: { expiresIn }, file })
      return this.transmit(to, inAlbum(message, album), { ...others, id: idOf(String(index)) })
    })
    const [, ...messages] = await Promise.all([announced, ...sent])
    return messages
  }

  /** Asks for everything that the first message to a chat needs, except for sending it. */
  async prepare(chat: string): Promise<void> {
    const to = toJid(chat)
    if (isNewsletter(to) || isBroadcast(to)) return
    await this.host.dispatcher.ready()
    await this.loadNames(to, [])
    await this.outbox.prepare(isGroup(to) ? (await this.host.roster.of(to)).members : [to])
  }

  async react(target: MessageRef, emoji: string): Promise<void> {
    if (isNewsletter(target.chat)) {
      await this.outbox.reactInChannel(target.chat, target.serverId, emoji)
      return
    }
    const reaction = { text: emoji, senderTimestampMs: this.link.now }
    if (isGroup(target.chat) && (await this.host.roster.of(target.chat)).isAnnouncements) {
      // The members of a community cannot see who else is in it, so reactions are encrypted.
      const { key: targetMessageKey, owner } = await this.findSecret(target)
      const sealed = this.vault.seal(owner, 'Enc Reaction', encode(ReactionMessage, reaction))
      await this.transmit(target.chat, { encReactionMessage: { targetMessageKey, ...sealed } })
      return
    }
    const key = await this.keyOf(target)
    await this.transmit(target.chat, { reactionMessage: { key, ...reaction } })
  }

  /** Changes how long the messages of a private chat last. Zero makes them stay. */
  async setTimer(person: string, seconds: number): Promise<void> {
    const chat = toJid(person)
    await this.loadNames(chat, [])
    await this.transmit(chat, {
      protocolMessage: {
        type: ProtocolType.EphemeralSetting,
        ephemeralExpiration: seconds,
        ephemeralSettingTimestamp: Math.floor(this.link.now / 1000)
      }
    })
    this.rememberTimer(chat, seconds)
    this.link.storage.journal.flush()
  }

  /** How long the messages of a chat last. The person must be loaded in the address book. */
  async timerOf(chat: string): Promise<number | undefined> {
    if (isGroup(chat)) return (await this.host.roster.of(chat)).expiresIn
    const id = this.link.addresses.signalAddress(chat)
    await this.timers.load([id])
    return this.timers.get(id)
  }

  /** The person must be loaded in the address book. */
  rememberTimer(person: string, seconds: number): void {
    const id = this.link.addresses.signalAddress(person)
    const update = () => {
      if ((this.timers.get(id) ?? 0) === seconds) return
      if (seconds > 0) this.timers.set(id, seconds)
      else this.timers.delete(id)
    }
    const loading = this.timers.load([id])
    if (loading) loading.then(update).catch((cause: unknown) => this.host.onError(cause))
    else update()
  }

  async edit(target: MessageRef, content: OutgoingText | string): Promise<void> {
    if (!target.fromMe) {
      throw new ArgoticError('INVALID_ARGUMENT', 'Only the messages of this account can be edited')
    }
    const key = await this.keyOf(target)
    const {
      text,
      mentions = [],
      preview
    } = typeof content === 'string' ? { text: content } : content
    await this.loadNames(target.chat, mentions)
    const context = { names: this.names, chat: target.chat, options: {} }
    const written = compose({ text, mentions, preview }, context)
    const editedMessage =
      (target instanceof QuotedMessage && withCaption(target.raw, written)) || written
    const change = {
      key,
      type: ProtocolType.MessageEdit,
      editedMessage,
      timestampMs: this.link.now
    }
    await this.transmit(target.chat, { editedMessage: { message: { protocolMessage: change } } })
  }

  async delete(target: MessageRef): Promise<void> {
    const key = await this.keyOf(target)
    await this.transmit(target.chat, { protocolMessage: { key, type: ProtocolType.Revoke } })
  }

  async pin(target: MessageRef, seconds = ONE_DAY_S): Promise<void> {
    const key = await this.keyOf(target)
    await this.transmit(target.chat, {
      pinInChatMessage: { key, type: PinType.Pin, senderTimestampMs: this.link.now },
      messageContextInfo: { messageAddOnDurationInSecs: seconds }
    })
  }

  async unpin(target: MessageRef): Promise<void> {
    const key = await this.keyOf(target)
    await this.transmit(target.chat, {
      pinInChatMessage: { key, type: PinType.Unpin, senderTimestampMs: this.link.now }
    })
  }

  async vote(poll: MessageRef, options: readonly string[]): Promise<void> {
    const { key, owner, options: offered } = await this.findSecret(poll)
    const unknown = options.find(option => !offered.includes(option))
    if (unknown !== undefined) {
      throw new ArgoticError('INVALID_ARGUMENT', `The poll has no option "${unknown}"`)
    }
    const choice = encode(PollVoteMessage, {
      selectedOptions: options.map(option => sha256(option))
    })
    await this.transmit(poll.chat, {
      pollUpdateMessage: {
        pollCreationMessageKey: key,
        vote: this.vault.seal(owner, 'Poll Vote', choice),
        senderTimestampMs: this.link.now
      }
    })
  }

  async answerEvent(event: MessageRef, answer: EventAnswer, extraGuests = 0): Promise<void> {
    const { key, owner } = await this.findSecret(event)
    const response = encode(EventResponseMessage, {
      response: EventAnswerType[answer],
      timestampMs: this.link.now,
      extraGuestCount: extraGuests
    })
    await this.transmit(event.chat, {
      encEventResponseMessage: {
        eventCreationMessageKey: key,
        ...this.vault.seal(owner, 'Event Response', response)
      }
    })
  }

  async markRead(...messages: MessageRef[]): Promise<void> {
    await this.mark(messages, (await this.host.sharesReads()) ? 'read' : 'read-self')
  }

  markPlayed(...messages: MessageRef[]): Promise<void> {
    return this.mark(messages, 'played')
  }

  /** If WhatsApp has already deleted the file, the phone is asked to upload it again. */
  async *readFile(message: QuotedMessage, options?: TransferOptions): AsyncGenerator<Buffer> {
    const { content } = message
    if (!('file' in content)) {
      throw new ArgoticError('INVALID_ARGUMENT', `Message ${message.id} has no file`)
    }
    const { file } = content
    const { media } = this.host
    try {
      yield* media.read(file, options)
      return
    } catch (error) {
      const isExpired = error instanceof MediaError && error.reason === 'expired'
      if (!isExpired || !isEncrypted(file)) throw error
    }
    file.directPath = await this.reuploads.request(await this.keyOf(message), file.key)
    yield* media.read(file, options)
  }

  /** What has to be sent once its file is in the servers, if it has one. */
  private async prepareFile(
    content: OutgoingContent,
    forChannel: boolean
  ): Promise<{ ready: OutgoingContent; file: SentFile | undefined }> {
    const { converter, media } = this.host
    const ready = await convertFiles(content, { converter, media })
    const attachment = attachmentIn(ready, forChannel)
    return { ready, file: attachment && (await this.upload(attachment, forChannel)) }
  }

  private async upload(attachment: Attachment, forChannel: boolean): Promise<SentFile> {
    const { kind, source, fileName, mimeType } = attachment
    const ready = readyFile(attachment, forChannel)
    return ready ?? this.host.media.upload(kind, source, { fileName, mimeType, forChannel })
  }

  private async mark(
    messages: readonly MessageRef[],
    type: 'played' | 'read' | 'read-self'
  ): Promise<void> {
    await this.link.addresses.load(
      messages.flatMap(({ chat, sender }) => (sender ? [chat, sender.jid] : [chat]))
    )
    const groups = Map.groupBy(messages, ({ chat, sender }) => `${chat} ${sender?.jid}`)
    for (const group of groups.values()) this.receipts.mark(group, type)
  }

  /** What is needed to add something encrypted to a message. */
  private async findSecret(
    target: MessageRef
  ): Promise<{ key: proto.MessageKey; owner: SecretOwner; options: string[] }> {
    const { chat, id, fromMe, sender } = target
    const key = await this.keyOf(target)
    const author = fromMe ? this.link.account.jid : (sender?.jid ?? chat)
    const owner = { chat, author, id }
    await this.vault.load(owner)
    const secret = this.vault.find(owner)
    if (!secret) throw new ArgoticError('SEND_FAILED', `This session did not receive message ${id}`)
    return { key, owner, options: secret.options }
  }

  /** The names in the chat must be loaded. */
  private async transmit(
    chat: string,
    message: proto.Message,
    options: SendOptions & { handle?: string } = {}
  ): Promise<Message> {
    const { id = createMessageId(), priority = 'normal', recipients, handle } = options
    const { waitForServer = true } = options
    const { name } = this.link.account
    const sender = this.ownName
    this.vault.remember({ chat, author: this.names.nameIn(chat, sender), id }, message)
    const left = Promise.withResolvers<Partial<Delivery>>()
    const onDeparture = waitForServer ? undefined : () => left.resolve({})
    const delivery = this.host.dispatcher.dispatch(
      () => this.outbox.send({ id, chat, message, recipients, handle, onDeparture }),
      { id, chat, priority }
    )
    if (!waitForServer) this.watch(delivery, left)
    const { timestamp = this.link.now, serverId } = await (waitForServer ? delivery : left.promise)
    const origin = { chat, sender, fromMe: true }
    return this.announcer.build(message, { id, origin, timestamp, name, serverId })
  }

  /** Whoever sent the message only finds out about a failure if it happens before it leaves. */
  private watch(delivery: Promise<Delivery>, left: PromiseWithResolvers<Partial<Delivery>>): void {
    let hasLeft = false
    left.promise.then(
      () => (hasLeft = true),
      () => undefined
    )
    delivery.then(left.resolve, (cause: unknown) => {
      if (hasLeft) this.host.onError(cause)
      else left.reject(cause)
    })
  }

  private get ownName(): string {
    const { jid, lid } = this.link.account
    return toUserJid(lid ?? jid)
  }

  private async keyOf({ id, chat, fromMe, sender }: MessageRef): Promise<proto.MessageKey> {
    await this.loadNames(chat, sender ? [sender.jid] : [])
    if (!isGroup(chat) && !isBroadcast(chat)) {
      return { remoteJid: this.names.nameIn(chat, chat), fromMe, id }
    }
    const author = fromMe ? this.ownName : sender?.jid
    if (!author) {
      throw new ArgoticError('INVALID_ARGUMENT', `The author of message ${id} is missing`)
    }
    return { remoteJid: chat, fromMe, id, participant: this.names.nameIn(chat, author) }
  }

  /** Loads what is needed to name people as the chat does. */
  private async loadNames(chat: string, people: readonly string[]): Promise<void> {
    const { addresses, devices } = this.link
    await addresses.load([chat, this.ownName, ...people.map(toJid)])
    if (isGroup(chat)) await this.host.roster.of(chat)
    // This is how the private identifier of a person becomes known. Sending needs our devices too,
    // and asking for everything at once saves a round trip.
    else if (isPhone(chat) && !addresses.lidOf(chat)) await devices.load([chat, this.ownName])
  }

  private learnTimer(event: MessagingEvents[keyof MessagingEvents][0]): void {
    if (!isPerson(event.chat)) return
    if (event instanceof Message) this.rememberTimer(event.chat, event.expiresIn ?? 0)
    else if ('seconds' in event) this.rememberTimer(event.chat, event.seconds)
  }

  private receiveFromPeer(message: proto.Message.ProtocolMessage, arrival: Arrival): void {
    const response = message.peerDataOperationRequestResponseMessage
    if (response?.peerDataOperationRequestType !== PeerRequest.MessageResend) {
      this.host.onPeerMessage(message, arrival)
      return
    }
    for (const { placeholderMessageResendResponse: copy } of response.peerDataOperationResult ??
      []) {
      if (copy?.webMessageInfoBytes) {
        this.announceCopy(decode(WebMessageInfo, copy.webMessageInfoBytes)).catch(
          (cause: unknown) => this.host.onError(cause)
        )
      }
    }
  }

  /** A message that this device could not read, handed over by the phone. */
  private async announceCopy(info: proto.WebMessageInfo): Promise<void> {
    const stored = readStoredMessage(info, this.link)
    if (!stored) return
    const { message, arrival } = stored
    const { chat, sender } = arrival.origin
    await this.link.addresses.load([chat, sender])
    this.vault.remember({ chat, author: toUserJid(sender), id: arrival.id }, message)
    await this.announcer.prepare(message, arrival)
    this.announcer.announce([message], arrival)
  }
}
