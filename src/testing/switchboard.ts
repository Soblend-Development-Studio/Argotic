import {
  STATUS_JID,
  deviceOf,
  isBroadcast,
  isGroup,
  isLid,
  isNewsletter,
  toUserJid
} from '../binary/jid.ts'
import { childrenOf, filterChildren, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { Addressing } from '../messages/addressing.ts'
import { hashDevices } from '../messages/outbox.ts'
import type { MockChannel } from './channel.ts'
import type { Endpoint } from './device.ts'
import type { MockGroup } from './group.ts'
import type { MockPhone } from './phone.ts'

/** Receipts that only tell the server that something arrived. */
const FOR_THE_SERVER: ReadonlySet<string | undefined> = new Set(['inactive', 'peer_msg', 'sender'])

/** Receipts for the device that sent something, or for the phone that keeps it. */
const FOR_ONE_DEVICE: ReadonlySet<string | undefined> = new Set([
  'hist_sync',
  'retry',
  'server-error'
])

/** Receipts that the other devices of the account also need, to stop showing the chat as unread. */
const SEEN: ReadonlySet<string> = new Set(['played', 'played-self', 'read', 'read-self'])

/** What a recipient sees of a message, apart from the copy encrypted for them. */
const FORWARDED: ReadonlySet<string> = new Set(['device-identity', 'meta'])

export interface Directory {
  /** Finds a user by phone number or by private identifier. */
  findPhone(jid: string): MockPhone | undefined
  findGroup(jid: string): MockGroup | undefined
  findChannel(jid: string): MockChannel | undefined
}

/** A device and the phone that it belongs to. */
interface Party {
  endpoint: Endpoint
  phone: MockPhone
}

/** Whether somebody is online, and who wants to know it. */
interface PresenceState {
  online: Set<Endpoint>
  watchers: Set<Endpoint>
  /** Seconds. */
  lastSeen: string | undefined
}

/** Carries messages and receipts between the devices of the simulated users. */
export class Switchboard {
  private readonly directory: Directory
  private readonly presences = new Map<MockPhone, PresenceState>()
  /** The name that each client gave in its current connection. */
  private readonly names = new Map<Endpoint, string>()

  constructor(directory: Directory) {
    this.directory = directory
  }

  /** Returns the acknowledgement for the device that sent the stanza, if it has one. */
  route(stanza: BinaryNode, endpoint: Endpoint, phone: MockPhone): BinaryNode | undefined {
    const sender = { endpoint, phone }
    const { id, to = '', participant, type } = stanza.attrs
    const channel = this.directory.findChannel(to)
    switch (stanza.tag) {
      case 'presence':
        this.receivePresence(stanza, sender)
        return undefined
      case 'chatstate':
        this.routeActivity(stanza, sender)
        return undefined
      case 'call':
        this.routeCall(stanza, sender)
        return node('ack', { class: 'call', id, from: to })
      case 'receipt': {
        const seen = childrenOf(findChild(stanza, 'list'))
        if (channel) for (const { attrs } of seen) channel.view(attrs.server_id)
        else this.routeReceipt(stanza, sender)
        return node('ack', { class: 'receipt', id, from: to, participant, type })
      }
    }
    let outcome: BinaryNode['attrs']
    if (isNewsletter(to)) outcome = channel?.receive(stanza, endpoint, phone) ?? { error: '404' }
    else if (isShared(to)) outcome = this.routeShared(stanza, sender)
    else outcome = this.routePrivate(stanza, sender)
    return node('ack', { class: 'message', id, from: to, t: now(), ...outcome })
  }

  /** A client that is not connected cannot be online, or ask about others. */
  disconnect(endpoint: Endpoint, phone: MockPhone): void {
    this.names.delete(endpoint)
    this.setOnline({ endpoint, phone }, false)
    for (const { watchers } of this.presences.values()) watchers.delete(endpoint)
  }

  private receivePresence({ attrs: { type, to, name } }: BinaryNode, sender: Party): void {
    if (type !== 'subscribe') {
      if (name) this.names.set(sender.endpoint, name)
      this.setOnline(sender, type === 'available')
      return
    }
    const person = this.directory.findPhone(to ?? '')
    if (!person) return
    this.presenceOf(person).watchers.add(sender.endpoint)
    sender.endpoint.deliver(this.describePresence(person))
  }

  private setOnline({ endpoint, phone }: Party, isOnline: boolean): void {
    const presence = this.presenceOf(phone)
    const before = presence.online.size > 0
    presence.online[isOnline ? 'add' : 'delete'](endpoint)
    if (presence.online.size > 0 === before) return
    presence.lastSeen = before ? now() : undefined
    for (const watcher of presence.watchers) watcher.deliver(this.describePresence(phone))
  }

  private describePresence(phone: MockPhone): BinaryNode {
    const { online, lastSeen } = this.presenceOf(phone)
    if (online.size > 0) return node('presence', { from: phone.lid })
    const last = phone.privacy.get('last') === 'none' ? 'deny' : lastSeen
    return node('presence', { from: phone.lid, type: 'unavailable', last })
  }

  private presenceOf(phone: MockPhone): PresenceState {
    let presence = this.presences.get(phone)
    if (!presence) {
      presence = { online: new Set(), watchers: new Set(), lastSeen: undefined }
      this.presences.set(phone, presence)
    }
    return presence
  }

  /** Tells the others in a chat that somebody is writing. */
  private routeActivity(
    { attrs: { to = '' }, content }: BinaryNode,
    { endpoint, phone }: Party
  ): void {
    const group = this.directory.findGroup(to)
    const recipient = this.directory.findPhone(to)
    const people = group?.members ?? (recipient ? [recipient] : [])
    const byLid = group ? group.addressing === 'lid' : isLid(to)
    const name = toUserJid(byLid ? endpoint.lid : endpoint.jid)
    const attributes = group ? { from: to, participant: name } : { from: name }
    for (const person of people) {
      if (person === phone || person.blocked.has(phone)) continue
      for (const receiver of [person, ...person.devices.values()]) {
        receiver.deliver(node('chatstate', attributes, content))
      }
    }
  }

  private routeCall({ attrs, content }: BinaryNode, { endpoint, phone }: Party): void {
    const recipient = this.directory.findPhone(attrs.to ?? '')
    if (!recipient || recipient.blocked.has(phone)) return
    const from = toUserJid(phone.username ? endpoint.lid : endpoint.jid)
    const attributes = { from, id: attrs.id, t: now() }
    for (const receiver of [recipient, ...recipient.devices.values()]) {
      receiver.deliver(node('call', attributes, content))
    }
  }

  private routePrivate(stanza: BinaryNode, sender: Party): BinaryNode['attrs'] {
    const to = stanza.attrs.to!
    const recipient = this.directory.findPhone(to)
    if (!recipient) return { error: '404' }
    const copies = childrenOf(findChild(stanza, 'participants'))
    if (copies.length === 0) {
      // Only for one device: something between devices of an account, or a message sent again.
      const target = this.find(to)
      if (!target) return { error: '404' }
      this.deliverPrivate(stanza, sender, target, filterChildren(stanza, 'enc'))
      return {}
    }
    for (const copy of copies) {
      const target = this.find(copy.attrs.jid!)
      if (target) this.deliverPrivate(stanza, sender, target, childrenOf(copy))
    }
    // Copies for the devices that were missing. The rest already have the message.
    if (stanza.attrs.device_fanout === 'false') return {}
    const naming = isLid(to) ? 'lid' : 'pn'
    const all = [...new Set([recipient, sender.phone])].flatMap(phone => addressesOf(phone, naming))
    const listed = [...copies.map(({ attrs }) => attrs.jid!), addressOf(sender.endpoint, naming)]
    return warnAboutMissing(all, hashDevices(listed))
  }

  private deliverPrivate(
    { attrs, content }: BinaryNode,
    { endpoint, phone }: Party,
    target: Party,
    envelopes: readonly BinaryNode[]
  ): void {
    // Whoever writes is not told that they are blocked.
    if (target.phone.blocked.has(phone)) return
    const { id, type, edit, category, recipient } = attrs
    const chat = toUserJid(attrs.to!)
    const byLid = isLid(chat)
    const isOwn = phone === target.phone
    const other = this.directory.findPhone(recipient ?? chat)!
    const attributes = {
      from: byLid ? endpoint.lid : endpoint.jid,
      id,
      type,
      edit,
      category,
      t: now(),
      notify: this.nameOf(endpoint, phone),
      sender_pn: byLid && !isOwn ? phone.shownJid : undefined,
      sender_lid: byLid || isOwn ? undefined : phone.lid,
      username: isOwn ? undefined : phone.username,
      recipient: isOwn ? (recipient ?? chat) : undefined,
      peer_recipient_pn: byLid && isOwn ? other.shownJid : undefined,
      peer_recipient_lid: byLid || !isOwn ? undefined : other.lid,
      peer_recipient_username: isOwn ? other.username : undefined
    }
    target.endpoint.deliver(node('message', attributes, [...envelopes, ...forwardedIn(content)]))
  }

  private routeShared(stanza: BinaryNode, sender: Party): BinaryNode['attrs'] {
    const { to: chat, participant, phash } = stanza.attrs
    const group = this.directory.findGroup(chat!)
    if (isGroup(chat!) && !group?.members.has(sender.phone)) return { error: '403' }
    const shared = filterChildren(stanza, 'enc')
    if (participant) {
      const target = this.find(participant)
      if (target) this.deliverShared(stanza, sender, target, shared)
      return {}
    }
    const listed = childrenOf(findChild(stanza, 'participants')).map(copy => ({
      party: this.find(copy.attrs.jid!),
      envelopes: childrenOf(copy)
    }))
    const copies = new Map(listed.map(({ party, envelopes }) => [party?.endpoint, envelopes]))
    // A status names in each message everybody who can see it.
    const named = listed.map(({ party }) => party?.phone).filter(phone => phone !== undefined)
    for (const phone of group?.members ?? new Set([sender.phone, ...named])) {
      for (const endpoint of [phone, ...phone.devices.values()]) {
        if (endpoint === sender.endpoint) continue
        const envelopes = [...(copies.get(endpoint) ?? []), ...shared]
        this.deliverShared(stanza, sender, { endpoint, phone }, envelopes)
      }
    }
    if (!group) return {}
    const all = [...group.members].flatMap(phone => addressesOf(phone, group.addressing))
    return warnAboutMissing(all, phash)
  }

  private deliverShared(
    { attrs, content }: BinaryNode,
    { endpoint, phone }: Party,
    target: Party,
    envelopes: readonly BinaryNode[]
  ): void {
    const { id, type, edit, to: chat } = attrs
    const addressing = this.directory.findGroup(chat!)?.addressing
    const byLid = addressing !== 'pn'
    const attributes = {
      from: chat,
      participant: byLid ? endpoint.lid : endpoint.jid,
      participant_pn: byLid ? phone.shownJid : undefined,
      participant_lid: byLid ? undefined : phone.lid,
      participant_username: phone.username,
      addressing_mode: addressing,
      id,
      type,
      edit,
      t: now(),
      notify: this.nameOf(endpoint, phone)
    }
    const tag = chat === STATUS_JID ? 'status' : 'message'
    target.endpoint.deliver(node(tag, attributes, [...envelopes, ...forwardedIn(content)]))
  }

  private routeReceipt({ attrs, content }: BinaryNode, { endpoint, phone }: Party): void {
    const { id, to, participant, type, recipient } = attrs
    if (FOR_THE_SERVER.has(type)) return
    const chat = to!
    const shared = isShared(chat)
    const byLid = isLid(shared ? (participant ?? endpoint.lid) : chat)
    const from = byLid ? endpoint.lid : endpoint.jid
    const receipt = {
      id,
      type,
      t: now(),
      from: shared ? chat : from,
      participant: shared ? from : undefined
    }
    if (type && SEEN.has(type)) {
      const copy = node('receipt', { ...receipt, recipient: shared ? undefined : chat }, content)
      for (const own of [phone, ...phone.devices.values()]) if (own !== endpoint) own.deliver(copy)
      if (type.endsWith('-self')) return
    }
    const target = this.find(shared ? (participant ?? endpoint.jid) : chat)
    if (!target) return
    if (FOR_ONE_DEVICE.has(type)) {
      const ownChat = phone === target.phone ? recipient : undefined
      target.endpoint.deliver(node('receipt', { ...receipt, recipient: ownChat }, content))
    } else if (phone !== target.phone) {
      for (const receiver of [target.phone, ...target.phone.devices.values()]) {
        receiver.deliver(node('receipt', receipt, content))
      }
    }
  }

  /** WhatsApp shows a dash when a client has not said the name of its account. */
  private nameOf(endpoint: Endpoint, phone: MockPhone): string {
    return endpoint === phone ? phone.name : (this.names.get(endpoint) ?? '-')
  }

  private find(jid: string): Party | undefined {
    const phone = this.directory.findPhone(jid)
    const id = deviceOf(jid)
    const endpoint = id === 0 ? phone : phone?.devices.get(id)
    return phone && endpoint && { endpoint, phone }
  }
}

function isShared(chat: string): boolean {
  return isGroup(chat) || isBroadcast(chat)
}

function forwardedIn(content: BinaryNode['content']): BinaryNode[] {
  return (content as readonly BinaryNode[]).filter(({ tag }) => FORWARDED.has(tag))
}

function addressOf({ jid, lid }: Endpoint, addressing: Addressing): string {
  return addressing === 'lid' ? lid : jid
}

function addressesOf(phone: MockPhone, addressing: Addressing): string[] {
  return [phone, ...phone.devices.values()].map(endpoint => addressOf(endpoint, addressing))
}

/** Tells the client that its list of devices is not the one of the server. */
function warnAboutMissing(all: readonly string[], listed: string | undefined): BinaryNode['attrs'] {
  const phash = hashDevices(all)
  return phash === listed ? {} : { phash }
}

function now(): string {
  return String(Math.floor(Date.now() / 1000))
}
