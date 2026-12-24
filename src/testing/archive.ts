import { isGroup } from '../binary/jid.ts'
import { findChild, node, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { aesGcmEncrypt, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import type { Message } from '../messages/message.ts'
import { parseMessage } from '../messages/parse.ts'
import { PeerRequest, ProtocolType } from '../messages/traits.ts'
import { MediaRetryNotification, WebMessageInfo, encode, type proto } from '../proto/index.ts'

const MAX_MESSAGES = 1000

// How a phone says what happened when it was asked to upload a file again.
const UPLOADED = 1
const NOT_FOUND = '2'

export type ArchivedMessage = Required<proto.HistorySyncMsg>

/** The messages that a phone keeps, and hands over to its clients when they ask for them. */
export class PhoneArchive {
  private readonly messages = new BoundedMap<ArchivedMessage>(MAX_MESSAGES)
  /** The order number of the newest message. */
  last = 0

  keep({ id, chat, fromMe, sender, timestamp, raw }: Message): void {
    const message = {
      key: { remoteJid: chat, fromMe, id, participant: isGroup(chat) ? sender.jid : undefined },
      message: raw,
      messageTimestamp: Math.floor(timestamp.getTime() / 1000),
      pushName: sender.name
    }
    this.messages.set(id, { message, msgOrderId: ++this.last })
  }

  /**
   * Answers a client that could not download the file of a message. `restore` uploads it again, and
   * returns its new path.
   */
  answerLostFile(
    request: BinaryNode,
    restore: (directPath: string) => string | undefined
  ): BinaryNode[] {
    const id = request.attrs.id!
    const origin = findChild(request, 'rmr')!
    const { content } = parseMessage(this.messages.get(id)?.message.message ?? {})
    const directPath = 'file' in content ? restore(content.file.directPath) : undefined
    if (!('file' in content) || !directPath) return [origin, node('error', { code: NOT_FOUND })]
    const answer = encode(MediaRetryNotification, { stanzaId: id, directPath, result: UPLOADED })
    const key = hkdfSha256(content.file.key, 32, 'WhatsApp Media Retry Notification')
    const iv = randomBytes(12)
    const sealed = aesGcmEncrypt(key, iv, answer, Buffer.from(id))
    return [node('encrypt', {}, [node('enc_p', {}, sealed), node('enc_iv', {}, iv)]), origin]
  }

  /** From the oldest to the newest. */
  get all(): Iterable<ArchivedMessage> {
    return this.messages.values()
  }

  /** Hands over messages that a client could not read. */
  resend(
    request: proto.Message.PeerDataOperationRequestMessage,
    stanzaId: string
  ): proto.Message.ProtocolMessage {
    const found = (request.placeholderMessageResendRequest ?? [])
      .map(({ messageKey }) => this.messages.get(messageKey?.id ?? ''))
      .filter(found => found !== undefined)
    return {
      type: ProtocolType.PeerDataResponse,
      peerDataOperationRequestResponseMessage: {
        peerDataOperationRequestType: PeerRequest.MessageResend,
        stanzaId,
        peerDataOperationResult: found.map(({ message }) => ({
          placeholderMessageResendResponse: { webMessageInfoBytes: encode(WebMessageInfo, message) }
        }))
      }
    }
  }
}
