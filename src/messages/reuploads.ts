import { toUserJid } from '../binary/jid.ts'
import { childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { aesGcmDecrypt, aesGcmEncrypt, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import { MediaError } from '../errors.ts'
import {
  MediaRetryNotification,
  ServerErrorReceipt,
  decode,
  encode,
  type proto
} from '../proto/index.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { Link } from './link.ts'

const ANSWER_TIMEOUT_MS = 30_000
const IV_SIZE = 12
const SUCCESS = 1

interface Request {
  secret: Buffer
  answer: PromiseWithResolvers<string>
}

/** WhatsApp deletes files after some weeks, but the phone can upload again the ones it has. */
export class Reuploads implements StanzaHandler {
  private readonly link: Pick<Link, 'account' | 'send'>
  private readonly requests = new Map<string, Request>()

  constructor(link: Pick<Link, 'account' | 'send'>) {
    this.link = link
  }

  /** Resolves with the new path of the file of a message. */
  async request(key: proto.MessageKey, mediaKey: Buffer): Promise<string> {
    const id = key.id!
    const ongoing = this.requests.get(id)
    if (ongoing) return ongoing.answer.promise

    const secret = hkdfSha256(mediaKey, 32, 'WhatsApp Media Retry Notification')
    const iv = randomBytes(IV_SIZE)
    const receipt = encode(ServerErrorReceipt, { stanzaId: id })
    const sealed = aesGcmEncrypt(secret, iv, receipt, Buffer.from(id))
    const answer = Promise.withResolvers<string>()
    const timer = setTimeout(() => {
      answer.reject(new MediaError('expired', 'The phone did not upload the file again'))
    }, ANSWER_TIMEOUT_MS)
    this.requests.set(id, { secret, answer })
    try {
      const { remoteJid: jid, fromMe, participant } = key
      const attributes = { id, to: toUserJid(this.link.account.jid), type: 'server-error' }
      this.link.send(
        node('receipt', attributes, [
          node('encrypt', {}, [node('enc_p', {}, sealed), node('enc_iv', {}, iv)]),
          node('rmr', { jid, from_me: String(fromMe === true), participant })
        ])
      )
      return await answer.promise
    } finally {
      clearTimeout(timer)
      this.requests.delete(id)
    }
  }

  process(notice: BinaryNode): void {
    const id = notice.attrs.id ?? ''
    const request = this.requests.get(id)
    if (!request) return
    const path = readPath(notice, id, request.secret)
    if (path) request.answer.resolve(path)
    else request.answer.reject(new MediaError('expired', 'The phone does not have the file either'))
  }
}

function readPath(notice: BinaryNode, id: string, secret: Buffer): string | undefined {
  const [sealed, iv] = childrenOf(findChild(notice, 'encrypt')).map(({ content }) => content)
  if (!Buffer.isBuffer(sealed) || !Buffer.isBuffer(iv)) return undefined
  try {
    const plaintext = aesGcmDecrypt(secret, iv, sealed, Buffer.from(id))
    const { result, directPath } = decode(MediaRetryNotification, plaintext)
    return result === SUCCESS ? directPath : undefined
  } catch {
    // Not sealed with the key of the file, so it does not come from who has it.
    return undefined
  }
}
