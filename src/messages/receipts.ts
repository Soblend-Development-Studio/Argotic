import { STATUS_JID, isBroadcast, isGroup, isLid } from '../binary/jid.ts'
import { childrenOf, filterChildren, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { WireNames } from './addressing.ts'
import type { Emit, MessagingEvents, Receipt } from './events.ts'
import type { Link } from './link.ts'
import type { MessageRef } from './message.ts'
import { learnPeople, peopleIn, readOrigin, type Origin } from './origin.ts'
import { personOf, publicJid } from './person.ts'
import type { Retries } from './retries.ts'

const STATUS: Record<string, Receipt['status'] | undefined> = {
  '': 'delivered',
  inactive: 'delivered',
  read: 'read',
  'read-self': 'read',
  played: 'played',
  'played-self': 'played'
}

/** What the receipts about a call have inside. They only matter to those who take part in it. */
const CALL_ACTIONS: ReadonlySet<string> = new Set(['accept', 'offer', 'reject'])

/** Tells others what happened to their messages, and learns what happened to ours. */
export class Receipts implements StanzaHandler {
  /** Whether this device appears as online. If it does not, WhatsApp shows a single tick. */
  online = false
  private readonly link: Link
  private readonly names: WireNames
  private readonly retries: Retries
  private readonly emit: Emit<MessagingEvents>

  constructor(link: Link, names: WireNames, retries: Retries, emit: Emit<MessagingEvents>) {
    this.link = link
    this.names = names
    this.retries = retries
    this.emit = emit
  }

  /** Confirms to the server that a message arrived and could be read. */
  confirm(message: BinaryNode, { fromMe }: Origin): void {
    let type: string | undefined
    if (message.attrs.category === 'peer') type = 'peer_msg'
    else if (fromMe) type = 'sender'
    else if (!this.online) type = 'inactive'
    this.link.reply(node('receipt', { ...receiptAttributes(message), type }))
  }

  /**
   * Marks messages of the same chat and the same person. With `read-self`, only the other devices
   * of this account find out.
   */
  mark(messages: readonly MessageRef[], type: 'played' | 'read' | 'read-self'): void {
    const [first, ...others] = messages
    const { addresses, now } = this.link
    const { chat, sender } = first
    const shared = isGroup(chat) || isBroadcast(chat)
    const participant = shared && sender ? this.names.nameIn(chat, sender.jid) : undefined
    const isHidden = chat === STATUS_JID && participant !== undefined && isLid(participant)
    const attributes = {
      id: first.id,
      to: addresses.lidOf(chat) ?? chat,
      participant,
      peer_participant_pn: isHidden ? addresses.phoneOf(participant) : undefined,
      type,
      class: classIn(chat),
      t: String(Math.floor(now / 1000))
    }
    const items = others.map(({ id }) => node('item', { id }))
    const list = items.length > 0 ? [node('list', {}, items)] : undefined
    this.link.send(node('receipt', attributes, list))
  }

  prepare(stanzas: readonly BinaryNode[]): Promise<void> | undefined {
    return this.link.addresses.load(stanzas.flatMap(peopleOfReceipt))
  }

  process(stanza: BinaryNode): void | Promise<void> {
    const { attrs } = stanza
    if (childrenOf(stanza).some(({ tag }) => CALL_ACTIONS.has(tag))) return
    learnPeople(stanza, this.link.addresses)
    const origin = readOrigin(stanza, this.link.account)
    if (attrs.type === 'retry') return this.retries.answer(stanza, origin)
    const groups = filterChildren(stanza, 'participants')
    if (attrs.participant === undefined && groups.length > 0) {
      for (const group of groups) this.receiveGrouped(group, origin)
      return
    }
    const items = childrenOf(findChild(stanza, 'list')).map(({ attrs: { id } }) => id!)
    this.announce(origin, attrs.type, [attrs.id!, ...items], attrs.t)
  }

  /** In large groups the server sends together the receipts of many people for one message. */
  private receiveGrouped(group: BinaryNode, { chat }: Origin): void {
    const id = group.attrs.key ?? group.attrs.message_id
    if (!id) return
    for (const { tag, attrs } of childrenOf(group)) {
      if (tag !== 'user' || !attrs.jid) continue
      const origin = { chat, sender: attrs.jid, fromMe: false }
      this.announce(origin, attrs.type ?? group.attrs.type, [id], attrs.t)
    }
  }

  private announce(origin: Origin, type = '', ids: string[], t: string | undefined): void {
    const status = STATUS[type]
    if (!status) return
    const { addresses } = this.link
    this.emit('receipt', {
      chat: publicJid(addresses, origin.chat),
      ids,
      sender: personOf(addresses, origin.sender),
      fromMe: origin.fromMe,
      status,
      timestamp: new Date(Number(t) * 1000)
    })
  }
}

/** Attributes that any receipt about a message has in common. */
export function receiptAttributes({ attrs }: BinaryNode): BinaryNode['attrs'] {
  const { id, from: to, participant, recipient } = attrs
  return { id, to, participant, recipient, class: classIn(to) }
}

function classIn(chat: string | undefined): string | undefined {
  return chat === STATUS_JID ? 'status' : undefined
}

function peopleOfReceipt(stanza: BinaryNode): string[] {
  const people = peopleIn(stanza)
  for (const group of filterChildren(stanza, 'participants')) {
    for (const { attrs } of childrenOf(group)) if (attrs.jid) people.push(attrs.jid)
  }
  return people
}
