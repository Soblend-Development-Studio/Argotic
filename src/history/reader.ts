import { isPerson, toUserJid } from '../binary/jid.ts'
import { asBuffer } from '../bytes.ts'
import { hasContent, readStoredMessage } from '../messages/announcer.ts'
import type { Link } from '../messages/link.ts'
import type { Message } from '../messages/message.ts'
import type { Messenger } from '../messages/messenger.ts'
import { isOwn } from '../messages/origin.ts'
import { publicJid } from '../messages/person.ts'
import { Pace } from '../pace.ts'
import {
  Conversation,
  HistorySync,
  HistorySyncMsg,
  decode,
  splitFields,
  splitStream,
  type proto
} from '../proto/index.ts'

// Numbers of the fields that can be too big to decode at once.
const CONVERSATIONS = 2
const MESSAGES = 2

/** A chat as it was before this client was linked. */
export interface PastChat {
  chat: string
  /** The name of the group, or the one that this account gave to the person. */
  name: string | undefined
  unreadCount: number
  /** From the oldest to the newest. */
  messages: Message[]
}

/** Where the part of a chat that the phone sent begins. */
export interface PastEdge {
  /** The oldest that it sent, which can be a notice, such as that somebody joined a group. */
  oldest: proto.WebMessageInfo | undefined
  /** One of the values of `Remainder`. */
  remainder: number | undefined
}

export type ReceiveChat = (chat: PastChat, edge: PastEdge) => Promise<void> | void

/**
 * Understands the history that the phone sends. Even if nobody wants the old messages, it says who
 * is who, and it has what is needed to read the votes of old polls and to write to acquaintances.
 */
export class HistoryReader {
  private readonly link: Link
  private readonly messenger: Messenger

  constructor(link: Link, messenger: Messenger) {
    this.link = link
    this.messenger = messenger
  }

  async read(pieces: AsyncIterable<Uint8Array>, receive: ReceiveChat | undefined): Promise<void> {
    const pace = new Pace()
    for await (const { number, whole, content } of splitStream(pieces)) {
      if (number === CONVERSATIONS) await this.readChat(content, receive, pace)
      else this.readDetails(decode(HistorySync, whole))
      await this.rest(pace)
    }
    this.link.storage.journal.flush()
  }

  private readDetails(details: proto.HistorySync): void {
    const { account, addresses } = this.link
    const { accounts = [], inlineContacts = [], phoneNumberToLidMappings = [] } = details
    const { nctSalt, pushnames = [] } = details
    for (const { pnJid, lidJid } of [...phoneNumberToLidMappings, ...inlineContacts]) {
      addresses.learn(pnJid, lidJid)
    }
    for (const { lid, username } of accounts) addresses.learnUsername(lid, username)
    for (const { id, pushname } of pushnames) {
      if (id && pushname && isOwn(id, account)) this.link.rename(pushname)
    }
    if (nctSalt) this.messenger.tokens.acceptSalt(asBuffer(nctSalt))
  }

  /** What is known about the chat comes after its messages, but they cannot be read without it. */
  private async readChat(
    bytes: Uint8Array,
    receive: ReceiveChat | undefined,
    pace: Pace
  ): Promise<void> {
    const details: Buffer[] = []
    const messages: Buffer[] = []
    for (const { number, whole, content } of splitFields(bytes)) {
      if (number === MESSAGES) messages.push(content)
      else details.push(whole)
    }
    const conversation = decode(Conversation, Buffer.concat(details))
    const { id, displayName, name, unreadCount = 0 } = conversation
    if (!id) return
    await this.meet(id, conversation)
    const past: Message[] = []
    let oldest: proto.WebMessageInfo | undefined
    // They come from the newest to the oldest.
    for (const stored of messages) {
      const { message: info } = decode(HistorySyncMsg, stored)
      if (!info) continue
      oldest = info
      const message = await this.readMessage(id, info, receive !== undefined)
      if (message) past.push(message)
      await this.rest(pace)
    }
    past.reverse().sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime())
    const chat = {
      chat: publicJid(this.link.addresses, id),
      name: displayName || name || undefined,
      unreadCount,
      messages: past
    }
    await receive?.(chat, { oldest, remainder: conversation.endOfHistoryTransferType })
  }

  private async meet(chat: string, conversation: proto.Conversation): Promise<void> {
    const { accountLid, ephemeralExpiration = 0, lidJid, pnJid } = conversation
    const { tcToken, tcTokenSenderTimestamp, tcTokenTimestamp } = conversation
    const { addresses } = this.link
    await addresses.load([chat])
    for (const other of [pnJid, lidJid, accountLid]) addresses.learn(chat, other)
    if (!isPerson(chat)) return
    this.messenger.rememberTimer(chat, ephemeralExpiration)
    if (!tcToken) return
    await this.messenger.tokens.accept(chat, {
      token: Buffer.from(tcToken),
      receivedAt: Number(tcTokenTimestamp ?? 0),
      givenAt: Number(tcTokenSenderTimestamp ?? 0)
    })
  }

  private async readMessage(
    chat: string,
    info: proto.WebMessageInfo,
    isWanted: boolean
  ): Promise<Message | undefined> {
    const stored = readStoredMessage({ ...info, key: { ...info.key, remoteJid: chat } }, this.link)
    if (!stored) return undefined
    const { message, arrival } = stored
    const { announcer, vault } = this.messenger
    const { sender } = arrival.origin
    await this.link.addresses.load([sender])
    vault.remember({ chat, author: toUserJid(sender), id: arrival.id }, message)
    if (!isWanted || !hasContent(message)) return undefined
    await announcer.prepare(message, arrival)
    return announcer.build(message, arrival)
  }

  /** What was learned is stored little by little too. */
  private async rest(pace: Pace): Promise<void> {
    const pause = pace.pause()
    if (!pause) return
    this.link.storage.journal.flush()
    await pause
  }
}
