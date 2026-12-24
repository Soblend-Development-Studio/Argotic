import { isGroup, isLid, toUserJid } from '../binary/jid.ts'
import { BoundedMap } from '../bounded-map.ts'
import { asBuffer, ownCopy } from '../bytes.ts'
import { aesGcmDecrypt, aesGcmEncrypt, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import type { proto } from '../proto/index.ts'
import { ByteReader, ByteWriter } from '../signal/bytes.ts'
import type { Records } from '../store/records.ts'
import type { Link } from './link.ts'
import { parseMessage } from './parse.ts'

const MAX_SECRETS = 256
const MAX_RECENT = 256
const IV_SIZE = 12
const KEY_SIZE = 32

export type SecretUse =
  | 'Enc Comment'
  | 'Enc Reaction'
  | 'Event Edit'
  | 'Event Response'
  | 'Message Edit'
  | 'Poll Edit'
  | 'Poll Vote'

/** Uses that also authenticate which message and which person they are about. */
const BOUND_USES: ReadonlySet<SecretUse> = new Set(['Event Response', 'Poll Vote'])

export interface SecretOwner {
  chat: string
  /** Who wrote the message that carries the secret. */
  author: string
  id: string
}

export interface MessageSecret {
  secret: Buffer
  /** The author as the message named them, because the name takes part in the encryption. */
  author: string
  /** Options of the poll, to give their names to the votes. */
  options: string[]
}

export interface SealedBySecret {
  encPayload?: Uint8Array
  encIv?: Uint8Array
}

const writer = new ByteWriter()

/**
 * Messages carry a secret that encrypts what others add to them later, like the votes of a poll.
 * Those of polls and events are stored. The rest are only remembered for a while, because every
 * message has one and very few are ever used.
 */
export class SecretVault {
  private readonly link: Link
  private readonly stored: Records<MessageSecret>
  private readonly recent = new BoundedMap<MessageSecret>(MAX_RECENT)

  constructor(link: Link) {
    this.link = link
    this.stored = link.storage.records('message-secret', MAX_SECRETS, { restore, serialize })
  }

  /** Brings a secret to memory. The people involved must be loaded in the address book. */
  load(owner: SecretOwner): Promise<void> | undefined {
    return this.stored.load([this.keyOf(owner)])
  }

  find(owner: SecretOwner): MessageSecret | undefined {
    const key = this.keyOf(owner)
    return this.stored.get(key) ?? this.recent.get(key)
  }

  remember(owner: SecretOwner, message: proto.Message): void {
    const secret = message.messageContextInfo?.messageSecret
    if (!secret) return
    const { content } = parseMessage(message)
    const entry = {
      secret: ownCopy(secret),
      author: toUserJid(owner.author),
      options: content.type === 'poll' ? content.options : []
    }
    if (content.type === 'poll' || content.type === 'event') {
      this.stored.set(this.keyOf(owner), entry)
    } else if (isGroup(owner.chat)) {
      this.recent.set(this.keyOf(owner), entry)
    }
  }

  /** Tries every pair of names that the author and the person who adds something may have used. */
  open(
    owner: SecretOwner,
    use: SecretUse,
    person: string,
    { encPayload, encIv }: SealedBySecret
  ): Buffer | undefined {
    const found = this.find(owner)
    if (!found || !encPayload || encIv?.length !== IV_SIZE) return undefined
    for (const author of this.namesOf(found.author)) {
      for (const name of this.namesOf(person)) {
        const { key, additionalData } = derive(found.secret, use, owner.id, author, name)
        try {
          return aesGcmDecrypt(key, encIv, encPayload, additionalData)
        } catch {
          continue
        }
      }
    }
    return undefined
  }

  /** Encrypts something that this account adds to a message whose secret is known. */
  seal(owner: SecretOwner, use: SecretUse, plaintext: Uint8Array): SealedBySecret {
    const { secret, author } = this.find(owner)!
    const { jid, lid } = this.link.account
    // Nobody could read it if one was named by phone number and the other by identifier.
    const person = toUserJid(isLid(author) && lid ? lid : jid)
    const { key, additionalData } = derive(secret, use, owner.id, author, person)
    const encIv = randomBytes(IV_SIZE)
    return { encIv, encPayload: aesGcmEncrypt(key, encIv, plaintext, additionalData) }
  }

  private namesOf(jid: string): Set<string> {
    const { addresses } = this.link
    const names = [toUserJid(jid), addresses.lidOf(jid), addresses.phoneOf(jid)]
    return new Set(names.filter(name => name !== undefined))
  }

  private keyOf({ chat, author, id }: SecretOwner): string {
    const { addresses } = this.link
    return `${addresses.signalAddress(chat)}/${addresses.signalAddress(toUserJid(author))}/${id}`
  }
}

function derive(
  secret: Buffer,
  use: SecretUse,
  id: string,
  author: string,
  person: string
): { key: Buffer; additionalData: Buffer | undefined } {
  return {
    key: hkdfSha256(secret, KEY_SIZE, id + author + person + use),
    additionalData: BOUND_USES.has(use) ? Buffer.from(`${id}\0${person}`) : undefined
  }
}

function serialize({ secret, author, options }: MessageSecret): Buffer {
  writer.reset().block(secret).block(Buffer.from(author)).uint8(options.length)
  for (const option of options) writer.block(Buffer.from(option))
  return writer.finish()
}

function restore(bytes: Buffer): MessageSecret {
  const reader = new ByteReader(bytes)
  const secret = reader.block()
  const author = reader.block().toString()
  const options = Array.from({ length: reader.uint8() }, () => reader.block().toString())
  return { secret: asBuffer(secret), author, options }
}
