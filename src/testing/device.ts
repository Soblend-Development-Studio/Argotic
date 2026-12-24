import type { BinaryNode } from '../binary/node.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { ServerConnection } from './connection.ts'

/** Somewhere stanzas can be delivered: a phone, or a client linked to it. */
export interface Endpoint {
  /** Address of the device by phone number. */
  readonly jid: string
  /** Address of the device by private identifier. */
  readonly lid: string
  deliver(stanza: BinaryNode): void
}

/** Stanzas that only matter at the moment, so they are not kept for later. */
const FLEETING: ReadonlySet<string> = new Set(['chatstate', 'presence'])

/** Stanzas that are answered with a receipt, unless they cannot be read. */
const ANSWERED: ReadonlySet<string> = new Set(['message', 'status'])

export interface UploadedKeys {
  registrationId: number
  identityKey: Buffer
  signedPreKey: PreKeyBundle['signedPreKey']
}

/** What the server knows about a client linked to a phone. */
export class LinkedDevice implements Endpoint {
  readonly id: number
  readonly jid: string
  readonly lid: string
  /** Key that the client must prove to have when it logs in. */
  readonly noiseKey: Buffer
  readonly keys: UploadedKeys
  readonly preKeys: { id: number; publicKey: Buffer }[] = []
  connection: ServerConnection | undefined
  /** Whether the client asked for live traffic after logging in. */
  active = false
  /** Stanzas that the client has not acknowledged. */
  readonly unacknowledged = new Map<string, BinaryNode>()
  /** Keys of the ones that were already sent through the current connection. */
  private readonly sent = new Set<string>()

  constructor(id: number, jid: string, lid: string, noiseKey: Buffer, keys: UploadedKeys) {
    this.id = id
    this.jid = jid
    this.lid = lid
    this.noiseKey = noiseKey
    this.keys = keys
  }

  connect(connection: ServerConnection): void {
    this.connection = connection
    this.active = false
    this.sent.clear()
  }

  disconnect(): void {
    this.connection = undefined
    this.active = false
  }

  /** Delivers a stanza now, or keeps it until the client comes back. */
  deliver(stanza: BinaryNode): void {
    const { tag, attrs } = stanza
    if (FLEETING.has(tag)) {
      this.connection?.send(stanza)
      return
    }
    const key = keyOf(tag, attrs.from, attrs)
    this.unacknowledged.set(key, stanza)
    if (!this.active) return
    this.sent.add(key)
    this.connection?.send(stanza)
  }

  /** Takes up to `limit` stanzas of the ones that arrived while the client was away. */
  takeOffline(limit: number): BinaryNode[] {
    const batch: BinaryNode[] = []
    for (const [key, stanza] of this.unacknowledged) {
      if (batch.length === limit) break
      if (this.sent.has(key)) continue
      this.sent.add(key)
      batch.push({ ...stanza, attrs: { ...stanza.attrs, offline: '0' } })
    }
    return batch
  }

  /** Receives an acknowledgement, or the receipt that does the same for a message or a status. */
  acknowledge({ attrs }: BinaryNode): void {
    const key = keyOf(attrs.class ?? 'message', attrs.to, attrs)
    this.unacknowledged.delete(key)
    this.sent.delete(key)
  }

  /** Hands over a one-time key, if there is any left. */
  takeBundle(): PreKeyBundle {
    return { ...this.keys, preKey: this.preKeys.shift() }
  }
}

/** Clients must repeat these attributes. In messages, the type of the answer is not the same. */
function keyOf(
  tag: string,
  from: string | undefined,
  { id, participant, type }: BinaryNode['attrs']
): string {
  return [tag, id, from, participant, ANSWERED.has(tag) ? '' : type].join(' ')
}
