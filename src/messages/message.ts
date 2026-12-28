import type { Readable } from 'node:stream'
import { STATUS_JID, isGroup } from '../binary/jid.ts'
import type { TransferOptions } from '../media/media.ts'
import { collect, save, toStream } from '../media/pieces.ts'
import type { proto } from '../proto/index.ts'
import type { MessageContent } from './content.ts'
import type { EventAnswer } from './events.ts'
import type { AlbumItem, OutgoingContent, OutgoingText, SendOptions } from './outgoing.ts'
import type { Person } from './person.ts'

/** Points to a message. Every message is also a reference to itself. */
export interface MessageRef {
  readonly id: string
  readonly chat: string
  readonly fromMe: boolean
  /** Needed in groups to point to the messages of others. */
  readonly sender?: { readonly jid: string }
  /** Number of the message in its channel. Needed to react to it. */
  readonly serverId?: number
}

/** What can be done with a message. */
export interface MessageActions {
  send(chat: string, content: OutgoingContent, options?: SendOptions): Promise<Message>
  sendAlbum(chat: string, items: readonly AlbumItem[], options?: SendOptions): Promise<Message[]>
  react(target: MessageRef, emoji: string): Promise<void>
  edit(target: MessageRef, content: OutgoingText | string): Promise<void>
  delete(target: MessageRef): Promise<void>
  pin(target: MessageRef, seconds?: number): Promise<void>
  unpin(target: MessageRef): Promise<void>
  vote(poll: MessageRef, options: readonly string[]): Promise<void>
  answerEvent(event: MessageRef, answer: EventAnswer, extraGuests?: number): Promise<void>
  markRead(...messages: MessageRef[]): Promise<void>
  markPlayed(...messages: MessageRef[]): Promise<void>
  readFile(message: QuotedMessage, options?: TransferOptions): AsyncIterable<Buffer>
}

export interface QuotedMessageDetails {
  id: string
  chat: string
  sender: Person
  fromMe: boolean
  content: MessageContent
  text: string | undefined
  raw: proto.Message
}

/**
 * A message as it appears inside the one that answers it. It is a copy made by whoever answers, so
 * nothing guarantees that it says the same as the original.
 */
export class QuotedMessage implements MessageRef {
  readonly id: string
  /** Address of the person, the group, the list or the channel. */
  readonly chat: string
  readonly sender: Person
  /** Sent from this account. */
  readonly fromMe: boolean
  readonly content: MessageContent
  /** The text of the message, or the caption of its media. */
  readonly text: string | undefined
  // Private fields, so that logging a message does not show the client that it belongs to.
  readonly #raw: proto.Message
  readonly #actions: MessageActions

  /** @internal */
  constructor(details: QuotedMessageDetails, actions: MessageActions) {
    this.id = details.id
    this.chat = details.chat
    this.sender = details.sender
    this.fromMe = details.fromMe
    this.content = details.content
    this.text = details.text
    this.#raw = details.raw
    this.#actions = actions
  }

  protected get actions(): MessageActions {
    return this.#actions
  }

  /** The message as it travels in the protocol. */
  get raw(): proto.Message {
    return this.#raw
  }

  get isGroup(): boolean {
    return isGroup(this.chat)
  }

  get isStatus(): boolean {
    return this.chat === STATUS_JID
  }

  /** An empty string removes the reaction. */
  react(emoji: string): Promise<void> {
    return this.actions.react(this, emoji)
  }

  /** Deletes the message for everyone. In a group, administrators can delete those of others. */
  delete(): Promise<void> {
    return this.actions.delete(this)
  }

  /**
   * The file of the message, in memory. `content.file.size` says how much it will be, and it is
   * never more than that.
   */
  download(options?: TransferOptions): Promise<Buffer> {
    return collect(this.actions.readFile(this, options))
  }

  /** Saves the file of the message, which appears in `path` when it is complete. */
  downloadTo(path: string, options?: TransferOptions): Promise<void> {
    return save(this.actions.readFile(this, options), path)
  }

  /**
   * The file of the message as it arrives. If it is not the one that was sent, the stream fails at
   * the end.
   */
  stream(options?: TransferOptions): Readable {
    return toStream(this.actions.readFile(this, options))
  }
}

export interface MessageDetails extends QuotedMessageDetails {
  timestamp: Date
  serverId: number | undefined
  mentions: readonly string[]
  mentionsMe: boolean
  quoted: QuotedMessage | undefined
  forwarded: boolean
  expiresIn: number | undefined
  album: string | undefined
}

export class Message extends QuotedMessage {
  readonly timestamp: Date
  /** Number of the message in its channel. */
  readonly serverId: number | undefined
  /** Addresses of the people mentioned in the text. */
  readonly mentions: readonly string[]
  readonly mentionsMe: boolean
  /** The message that this one answers. */
  readonly quoted: QuotedMessage | undefined
  readonly forwarded: boolean
  /** Seconds that the message lasts in a chat with disappearing messages. */
  readonly expiresIn: number | undefined
  /** Id of the message that announced the album this one belongs to. */
  readonly album: string | undefined

  /** @internal */
  constructor(details: MessageDetails, actions: MessageActions) {
    super(details, actions)
    this.timestamp = details.timestamp
    this.serverId = details.serverId
    this.mentions = details.mentions
    this.mentionsMe = details.mentionsMe
    this.quoted = details.quoted
    this.forwarded = details.forwarded
    this.expiresIn = details.expiresIn
    this.album = details.album
  }

  /** Answers in the same chat, quoting this message. Statuses are answered in private. */
  reply(content: OutgoingContent, options: SendOptions = {}): Promise<Message> {
    return this.actions.send(this.answerChat, content, this.answerOptions(options))
  }

  /** Answers with images and videos together. */
  replyAlbum(items: readonly AlbumItem[], options: SendOptions = {}): Promise<Message[]> {
    return this.actions.sendAlbum(this.answerChat, items, this.answerOptions(options))
  }

  /**
   * Changes the text of a message of this account, or the caption of its media. WhatsApp allows it
   * for about 15 minutes.
   */
  edit(content: OutgoingText | string): Promise<void> {
    return this.actions.edit(this, content)
  }

  /** Keeps the message at the top of the chat, for a day unless another time is given. */
  pin(seconds?: number): Promise<void> {
    return this.actions.pin(this, seconds)
  }

  unpin(): Promise<void> {
    return this.actions.unpin(this)
  }

  /** Chooses options of a poll. An empty list withdraws the vote. */
  vote(options: readonly string[]): Promise<void> {
    return this.actions.vote(this, options)
  }

  /** Says whether this account comes to an event, and with how many people more. */
  answerEvent(answer: EventAnswer, extraGuests?: number): Promise<void> {
    return this.actions.answerEvent(this, answer, extraGuests)
  }

  markRead(): Promise<void> {
    return this.actions.markRead(this)
  }

  /** Marks a voice message as played. */
  markPlayed(): Promise<void> {
    return this.actions.markPlayed(this)
  }

  private get answerChat(): string {
    return this.isStatus ? this.sender.jid : this.chat
  }

  private answerOptions(options: SendOptions): SendOptions {
    return { quote: this, expiresIn: this.expiresIn, ...options }
  }
}
