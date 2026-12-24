import { isGroup, isLid, isPerson, toJid, toUserJid } from '../binary/jid.ts'
import { childrenOf, node, type BinaryNode } from '../binary/node.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import { peopleIn } from '../messages/origin.ts'
import { personOf, publicJid } from '../messages/person.ts'
import type { Receipts } from '../messages/receipts.ts'
import type { TrustTokens } from '../messages/trust-tokens.ts'
import type { AccountEvents, PresenceState } from './events.ts'

export interface PresenceParts {
  tokens: TrustTokens
  receipts: Receipts
  emit: Emit<Pick<AccountEvents, 'presence'>>
}

/** Says whether this account is online or typing, and learns it about others. */
export class Presence {
  private readonly link: Link
  private readonly parts: PresenceParts

  /** @internal */
  constructor(link: Link, parts: PresenceParts) {
    this.link = link
    this.parts = parts
  }

  /** While a client is online, WhatsApp does not show notifications on the phone. */
  setOnline(isOnline: boolean): void {
    this.parts.receipts.online = isOnline
    this.announce()
  }

  /**
   * Has to be repeated on each connection, and when the account changes its name: those who receive
   * a message from this client see the name that goes here.
   * @internal
   */
  announce(): void {
    const { account, storage } = this.link
    const type = this.parts.receipts.online ? 'available' : 'unavailable'
    // The server rejects names that could be mistaken for an address.
    const name = account.name?.replaceAll('@', '')
    this.link.reply(node('presence', { type, name }))
    storage.journal.flush()
  }

  /** Shows "typing…" in a chat. It goes away by itself after some seconds. */
  typing(chat: string): Promise<void> {
    return this.tell(chat, node('composing'))
  }

  /** Shows that a voice message is being recorded. */
  recording(chat: string): Promise<void> {
    return this.tell(chat, node('composing', { media: 'audio' }))
  }

  /** Stops showing any of them. */
  idle(chat: string): Promise<void> {
    return this.tell(chat, node('paused'))
  }

  /** Asks for the `presence` events of a person. It has to be repeated on each connection. */
  async subscribe(person: string): Promise<void> {
    const { tokens } = this.parts
    const to = await this.addressOf(person)
    await tokens.loadPerson(to)
    const token = tokens.tokenOf(to)
    const proof = token && [node('tctoken', {}, token)]
    this.link.send(node('presence', { type: 'subscribe', to }, proof))
  }

  /** @internal */
  prepare(stanzas: readonly BinaryNode[]): Promise<void> | undefined {
    return this.link.addresses.load(stanzas.flatMap(peopleIn))
  }

  /**
   * Receives `<presence>` and `<chatstate>`.
   * @internal
   */
  process(stanza: BinaryNode): void {
    const { from = '', participant = from, type, last } = stanza.attrs
    // The presence of a group is only how many people are online.
    if (stanza.tag === 'presence' && isGroup(from)) return
    let state: PresenceState = type === 'unavailable' ? 'offline' : 'online'
    if (stanza.tag === 'chatstate') {
      const [activity] = childrenOf(stanza)
      if (activity.tag !== 'composing') state = 'paused'
      else state = activity.attrs.media === 'audio' ? 'recording' : 'typing'
    }
    const { addresses } = this.link
    this.parts.emit('presence', {
      chat: publicJid(addresses, from),
      sender: personOf(addresses, participant),
      state,
      lastSeen: last && /^\d+$/.test(last) ? new Date(Number(last) * 1000) : undefined
    })
  }

  private async tell(chat: string, activity: BinaryNode): Promise<void> {
    const to = await this.addressOf(chat)
    const { jid, lid } = this.link.account
    const from = toUserJid(isLid(to) && lid ? lid : jid)
    this.link.send(node('chatstate', { to, from }, [activity]))
  }

  private async addressOf(chat: string): Promise<string> {
    const { addresses, devices } = this.link
    const jid = toJid(chat)
    // Their answers only carry the private identifier, so it has to be known from now on.
    if (isPerson(jid)) await devices.load([jid])
    return addresses.lidOf(jid) ?? jid
  }
}
