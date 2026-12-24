import { pipeline } from 'node:stream'
import { createInflate } from 'node:zlib'
import { toJid, toUserJid } from '../binary/jid.ts'
import { node } from '../binary/node.ts'
import { ArgoticError, MediaError } from '../errors.ts'
import { Limiter } from '../limiter.ts'
import { remoteFile } from '../media/file.ts'
import type { Media } from '../media/media.ts'
import type { Link } from '../messages/link.ts'
import type { Message } from '../messages/message.ts'
import type { Messenger } from '../messages/messenger.ts'
import { createMessageId } from '../messages/outbox.ts'
import { PeerRequest, ProtocolType, Remainder } from '../messages/traits.ts'
import { HistorySyncNotification, decode, encode, type proto } from '../proto/index.ts'
import { HistoryReader, type PastChat, type PastEdge, type ReceiveChat } from './reader.ts'

const DEFAULT_COUNT = 50
const ANSWER_TIMEOUT_MS = 60_000
const INFLATED_PIECE_SIZE = 65_536

type Notice = proto.Message.HistorySyncNotification
type Question = proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest

interface Answer extends Partial<PastEdge> {
  messages: Message[]
}

/** Part of the history of the account. */
export interface HistoryPart extends PastChat {
  /** How much of the history the phone has sent, from 0 to 100. */
  progress: number
}

export interface HistoryHost {
  messenger: Messenger
  media: Media
  /** Undefined if nobody wants the old messages. The next chat waits until this one is resolved. */
  announce: ((part: HistoryPart) => Promise<void>) | undefined
  onError(cause: unknown): void
}

/** What happened before this client was linked. The phone sends it in encrypted files. */
export class History {
  private readonly link: Link
  private readonly host: HistoryHost
  private readonly reader: HistoryReader
  /** One at a time, because each part can have thousands of messages. */
  private readonly turns = new Limiter(1)
  private readonly pending = new Set<string>()
  private readonly requests = new Map<string, PromiseWithResolvers<Answer>>()

  /** @internal */
  constructor(link: Link, host: HistoryHost) {
    this.link = link
    this.host = host
    this.reader = new HistoryReader(link, host.messenger)
  }

  /**
   * Asks the phone for the messages of a chat that came before one and before this client was
   * linked, from the oldest to the newest. They can be fewer than `count`, and when there is none,
   * the phone has no more.
   *
   * The phone answers while WhatsApp is open on it. What it sends after the call fails arrives like
   * the rest of the history.
   */
  async before(message: Message, count: number = DEFAULT_COUNT): Promise<Message[]> {
    const chat = toJid(message.chat)
    const { addresses } = this.link
    await addresses.load([chat])
    const question = { chatJid: addresses.lidOf(chat) ?? chat, onDemandMsgCount: count }
    const seconds = Math.floor(message.timestamp.getTime() / 1000)
    let answer = await this.ask({ ...question, ...startingAt(message, seconds) })
    if (!answer.oldest && answer.remainder === Remainder.Withheld) {
      // The phone counts what this client received since it was linked, and then leaves it out. When
      // it is not told where to start, it starts at that moment.
      answer = await this.ask(question)
      if (Number(answer.oldest?.messageTimestamp) > seconds) return []
    }
    // In a big group there can be a stretch with nothing but notices.
    while (answer.messages.length === 0 && answer.oldest && answer.remainder === Remainder.More) {
      const { key, messageTimestamp } = answer.oldest
      answer = await this.ask({ ...question, ...startingAt(key, Number(messageTimestamp)) })
    }
    return answer.messages
  }

  /**
   * The phone sent a part. It is stored to go on with it if the process ends in the middle.
   * @internal
   */
  receive(notice: Notice, id: string): void {
    const request = this.requests.get(notice.peerDataRequestSessionId ?? '')
    if (request) {
      this.answer(notice, request.resolve).catch(request.reject)
      return
    }
    this.link.storage.journal.put('history', id, encode(HistorySyncNotification, notice))
    void this.finish(id, notice)
  }

  /**
   * Continues, on each connection, with the parts that could not be read before.
   * @internal
   */
  async resume(): Promise<void> {
    const stored = await this.link.storage.list('history')
    for (const [id, bytes] of stored) void this.finish(id, decode(HistorySyncNotification, bytes))
  }

  private async ask(question: Question): Promise<Answer> {
    const id = createMessageId()
    const answer = Promise.withResolvers<Answer>()
    this.requests.set(id, answer)
    const timer = setTimeout(() => {
      answer.reject(new ArgoticError('QUERY_TIMEOUT', 'The phone did not send the history'))
    }, ANSWER_TIMEOUT_MS)
    const request = {
      protocolMessage: {
        type: ProtocolType.PeerDataRequest,
        peerDataOperationRequestMessage: {
          peerDataOperationRequestType: PeerRequest.HistoryOnDemand,
          historySyncOnDemandRequest: { ...question, supportInlineResponse: true }
        }
      }
    }
    try {
      const { outbox } = this.host.messenger
      const [found] = await Promise.all([answer.promise, outbox.sendToPhone(request, id)])
      return found
    } finally {
      clearTimeout(timer)
      this.requests.delete(id)
    }
  }

  private async answer(notice: Notice, resolve: (answer: Answer) => void): Promise<void> {
    let answer: Answer = { messages: [] }
    await this.read(notice, ({ messages }, edge) => void (answer = { ...edge, messages }))
    resolve(answer)
  }

  private async finish(id: string, notice: Notice): Promise<void> {
    if (this.pending.has(id)) return
    this.pending.add(id)
    const { announce } = this.host
    const { progress = 100 } = notice
    try {
      await this.read(notice, announce && (chat => announce({ ...chat, progress })))
      const to = toUserJid(this.link.account.jid)
      this.link.reply(node('receipt', { id, to, type: 'hist_sync' }))
    } catch (error) {
      if (isTemporary(error)) return
      this.host.onError(error)
    } finally {
      this.pending.delete(id)
    }
    const { journal } = this.link.storage
    journal.put('history', id, undefined)
    journal.flush()
  }

  private read(notice: Notice, receive: ReceiveChat | undefined): Promise<void> {
    return this.turns.run(async () => {
      const compressed = await this.download(notice)
      if (compressed) await this.reader.read(inflate(compressed), receive)
    })
  }

  /** Some notices only say that there is no history. */
  private async download(notice: Notice): Promise<Uint8Array | undefined> {
    const { initialHistBootstrapInlinePayload: inline, directPath } = notice
    if (inline || !directPath) return inline
    return this.host.media.download(remoteFile('history', notice))
  }
}

function startingAt(key: { id?: string; fromMe?: boolean } | undefined, seconds: number): Question {
  return {
    oldestMsgId: key?.id,
    oldestMsgFromMe: key?.fromMe,
    oldestMsgTimestampMs: seconds * 1000
  }
}

function inflate(compressed: Uint8Array): AsyncIterable<Buffer> {
  const inflater = createInflate({ chunkSize: INFLATED_PIECE_SIZE })
  // Whoever reads the inflater receives the error too.
  pipeline([compressed], inflater, () => undefined)
  return inflater
}

/** Whether trying again on the next connection may work. */
function isTemporary(error: unknown): boolean {
  if (error instanceof MediaError) return error.reason === 'unreachable'
  return error instanceof ArgoticError && /^(CONNECTION|QUERY|STORE)_/.test(error.code)
}
