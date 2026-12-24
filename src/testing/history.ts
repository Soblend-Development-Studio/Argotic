import { deflateSync } from 'node:zlib'
import { isGroup, isPerson } from '../binary/jid.ts'
import type { RemoteFile } from '../media/file.ts'
import { Remainder } from '../messages/traits.ts'
import { HistorySync, encode, type proto } from '../proto/index.ts'
import type { ArchivedMessage } from './archive.ts'

type Notice = proto.Message.HistorySyncNotification

/** What the phone sends first, so that the client has something to show soon. */
const FIRST_MESSAGES = 10
const DONE = 100

const HistoryType = { Bootstrap: 0, Recent: 3, PushNames: 4, OnDemand: 6 } as const

export interface HistorySource {
  /** Every message that the phone keeps, from the oldest to the newest. */
  messages: Iterable<ArchivedMessage>
  /** What the phone knows about a chat, besides its messages. */
  describe(chat: string): Promise<proto.Conversation>
  contactSalt: Buffer
  /** Uploads a part that is too big to go inside a message. */
  upload(contents: Buffer): RemoteFile
}

/** What a phone sends to a client that was just linked. */
export async function* writeHistory(source: HistorySource): AsyncGenerator<Notice> {
  const chats = [...groupByChat(source.messages)]
  const older = chats.filter(([, messages]) => messages.length > FIRST_MESSAGES)
  const names = new Map<string, string>()
  for (const { message } of source.messages) {
    const { participant, pushName, key } = message
    const author = participant ?? key?.remoteJid
    if (author && pushName && !key?.fromMe) names.set(author, pushName)
  }
  const described = await Promise.all(
    chats.map(async ([chat, messages]) => ({
      ...(await source.describe(chat)),
      unreadCount:
        messages.length - 1 - messages.findLastIndex(({ message }) => message.key?.fromMe),
      messages: messages.slice(-FIRST_MESSAGES).reverse()
    }))
  )
  yield inline({
    syncType: HistoryType.Bootstrap,
    progress: older.length > 0 ? DONE / 2 : DONE,
    conversations: described,
    phoneNumberToLidMappings: described.map(({ pnJid, lidJid }) => ({ pnJid, lidJid })),
    accounts: described.map(({ lidJid, username }) => ({ lid: lidJid, username })),
    nctSalt: source.contactSalt
  })
  yield inline({
    syncType: HistoryType.PushNames,
    pushnames: [...names].map(([id, pushname]) => ({ id, pushname }))
  })
  if (older.length === 0) return
  const rest = {
    syncType: HistoryType.Recent,
    progress: DONE,
    conversations: await Promise.all(
      older.map(async ([chat, messages]) => ({
        ...(await source.describe(chat)),
        messages: messages.slice(0, -FIRST_MESSAGES).reverse()
      }))
    )
  }
  const file = source.upload(pack(rest))
  const { directPath, size: fileLength, key: mediaKey, sha256, encryptedSha256 } = file
  yield {
    ...summaryOf(rest),
    directPath,
    fileLength,
    mediaKey,
    fileSha256: sha256,
    fileEncSha256: encryptedSha256
  }
}

/** A client that asks for the messages before one. */
export interface EarlierRequest {
  id: string
  question: proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest
  /** The newest message that the phone had when the client was linked. */
  boundary: number
}

/**
 * Answers like a phone does. It counts what the client received since it was linked, and then leaves
 * it out. Without a message to start from, it starts at that moment, and if it does not have the
 * message it does not answer.
 */
export async function writeEarlier(
  { messages, describe }: Pick<HistorySource, 'describe' | 'messages'>,
  { id, question, boundary }: EarlierRequest
): Promise<Notice | undefined> {
  const { chatJid = '', oldestMsgId, onDemandMsgCount = 0 } = question
  const chat = await describe(chatJid)
  const all = groupByChat(messages).get(chat.id!) ?? []
  const isOld = ({ msgOrderId }: ArchivedMessage) => msgOrderId <= boundary
  const end = oldestMsgId
    ? all.findIndex(({ message }) => message.key?.id === oldestMsgId)
    : all.filter(isOld).length
  if (end < 0) return undefined
  const start = Math.max(0, end - onDemandMsgCount)
  const found = all.slice(start, end).filter(isOld)
  const left = found.length > 0 ? Remainder.More : Remainder.Withheld
  const conversation = {
    ...chat,
    messages: found.reverse(),
    endOfHistoryTransferType: start === 0 ? Remainder.Nothing : left
  }
  return {
    ...inline({ syncType: HistoryType.OnDemand, progress: DONE, conversations: [conversation] }),
    peerDataRequestSessionId: id
  }
}

function groupByChat(messages: Iterable<ArchivedMessage>): Map<string, ArchivedMessage[]> {
  const chats = Map.groupBy(messages, ({ message }) => message.key!.remoteJid!)
  for (const chat of chats.keys()) if (!isPerson(chat) && !isGroup(chat)) chats.delete(chat)
  return chats
}

function inline(history: proto.HistorySync): Notice {
  return { ...summaryOf(history), initialHistBootstrapInlinePayload: pack(history) }
}

function summaryOf({ syncType, progress }: proto.HistorySync): Notice {
  return { syncType, progress }
}

function pack(history: proto.HistorySync): Buffer {
  return deflateSync(encode(HistorySync, history))
}
