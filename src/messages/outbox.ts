import {
  STATUS_JID,
  isBroadcast,
  isGroup,
  isLid,
  isNewsletter,
  isPhone,
  toJid,
  toUserJid
} from '../binary/jid.ts'
import { node, type Attributes, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { randomBytes, sha256 } from '../crypto/primitives.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import { Message, decode, encode, type proto } from '../proto/index.ts'
import { OutgoingSenderKey } from '../signal/sender-key.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { WireNames } from './addressing.ts'
import { LateCopies } from './late-copies.ts'
import type { Link } from './link.ts'
import { isOwn } from './origin.ts'
import { pad } from './padding.ts'
import { Sealer, isHosted, type Envelopes, type Target } from './sealer.ts'
import type { SentEntry, SentLog } from './sent-log.ts'
import { PeerRequest, ProtocolType, traitsOf, type MessageTraits } from './traits.ts'
import type { TrustTokens } from './trust-tokens.ts'

const MESSAGE_ID_PREFIX = '3EB0'
const MAX_DISPUTES_REMEMBERED = 256

// Values of the `edit` attribute in channels.
const CHANNEL_EDITED = '3'
const CHANNEL_DELETED = '8'

/** What has to be known about a group to write in it. */
export interface GroupRoster {
  /** People in the group, with the identifiers that the group uses. */
  readonly members: readonly string[]
  /** The ones of them who are administrators, or the owner. */
  readonly admins: readonly string[]
  /** Seconds that messages last. Zero if they do not disappear. */
  readonly expiresIn: number
  /** It is the group of announcements of a community, where reactions have to be encrypted. */
  readonly isAnnouncements: boolean
}

export interface Roster {
  /** The members end up loaded in the address book. */
  of(group: string): Promise<GroupRoster>
  /** Asks for it again. The one there was is used in the meantime. */
  refresh(group: string): Promise<GroupRoster>
}

export interface OutgoingMessage {
  id: string
  /** A person can be given by any of their two identifiers. */
  chat: string
  message: proto.Message
  /** Who can see a status. By default, the same people as the previous one. */
  recipients?: readonly string[]
  /** What the server calls the file of a message for a channel. */
  handle?: string
  /** Called when the message is on its way, which can be more than once if it is sent again. */
  onDeparture?: () => void
}

export interface Delivery {
  /** Milliseconds, according to the server. */
  timestamp: number
  /** Number of the message in a channel. */
  serverId: number | undefined
}

export interface OutboxParts {
  names: WireNames
  roster: Roster
  sentLog: SentLog
  tokens: TrustTokens
  /** Something failed that nobody was waiting for. */
  onError(cause: unknown): void
}

export interface ResendRequest {
  receipt: BinaryNode
  device: string
  attempt: number
  bundle: PreKeyBundle | undefined
}

/** A message that is on its way to the server. */
interface Departure {
  acknowledgement: Promise<BinaryNode>
  /** Called with the hash of the devices that the server knows, if it says that some are missing. */
  onMissing?: (phash: string) => void
}

/** A message for a person, ready to be encrypted for any of their devices or of ours. */
interface Letter {
  /** The person and this account, named in the same way. Only one if they are the same. */
  people: readonly string[]
  traits: MessageTraits
  plaintext: Buffer
  /** What our other devices receive, which also says who the message was for. */
  ownCopy: Buffer
}

/** A message encrypted for a group of people. */
interface Sealed {
  people: readonly string[]
  /** Every device that should have received a copy, including this one. */
  devices: readonly string[]
  envelopes: Envelopes
  /** The message as it was before encrypting it. */
  plaintext: Buffer
}

const NO_ENVELOPES: Envelopes = { nodes: [], sealed: [], introduces: false }

/** Encrypts messages for every device that has to receive them, and hands them to the server. */
export class Outbox {
  private readonly link: Link
  private readonly names: WireNames
  private readonly roster: Roster
  private readonly sentLog: SentLog
  private readonly tokens: TrustTokens
  private readonly sealer: Sealer
  private readonly late: LateCopies
  private readonly turns = new Map<string, Promise<void>>()
  /** Hashes of the server that are not like ours in a chat, although we have asked again. */
  private readonly disputes = new BoundedMap<string>(MAX_DISPUTES_REMEMBERED)

  constructor(link: Link, parts: OutboxParts) {
    this.link = link
    this.names = parts.names
    this.roster = parts.roster
    this.sentLog = parts.sentLog
    this.tokens = parts.tokens
    this.sealer = new Sealer(link)
    this.late = new LateCopies(cause => parts.onError(cause))
  }

  /** Has to be called on each connection. */
  async resume(): Promise<void> {
    this.late.resume()
    await this.prepare()
  }

  /** Resolves when every device has a copy of what was sent, or after a few seconds. */
  settle(): Promise<void> {
    return this.late.settle()
  }

  /**
   * Gets the keys that are missing to write to these people, so that their first message does not
   * wait for them. Every message also carries a copy for the other devices of this account.
   */
  async prepare(people: readonly string[] = []): Promise<void> {
    const everybody = [...new Set([...people, this.ownName])]
    await this.sealer.discover(everybody)
    await this.sealer.openSessions(this.sealer.targetsFor(this.devicesOf(everybody)))
  }

  /** Resolves when the server has the message. */
  async send(message: OutgoingMessage): Promise<Delivery> {
    const { chat, onDeparture } = message
    const { acknowledgement, onMissing } = await this.inTurn(chat, () => this.depart(message))
    if (onDeparture) this.link.storage.journal.afterCommit(onDeparture)
    this.link.storage.journal.flush()
    const { t, error, phash, server_id: serverId } = (await acknowledgement).attrs
    if (error) {
      throw new ArgoticError('SEND_FAILED', `WhatsApp rejected the message with code ${error}`, {
        cause: new QueryError(Number(error), '')
      })
    }
    if (phash) onMissing?.(phash)
    return {
      timestamp: t ? Number(t) * 1000 : this.link.now,
      serverId: serverId ? Number(serverId) : undefined
    }
  }

  /** Reactions in channels are public too, and point to the message by its number. */
  async reactInChannel(
    channel: string,
    serverId: number | undefined,
    emoji: string
  ): Promise<void> {
    if (serverId === undefined) {
      throw new ArgoticError(
        'INVALID_ARGUMENT',
        'The number of the message in the channel is missing'
      )
    }
    const attributes = {
      id: createMessageId(),
      type: 'reaction',
      to: channel,
      server_id: String(serverId),
      edit: emoji === '' ? '7' : undefined
    }
    const reaction = node('reaction', { code: emoji || undefined })
    await this.link.deliver(node('message', attributes, [reaction]))
  }

  /** Sends again a message to one device, with a new session if the one there was does not work. */
  async resend(entry: SentEntry, request: ResendRequest): Promise<void> {
    const { id, chat, message: sent, timestamp } = entry
    const { account, keyRing } = this.link
    const { receipt, device, attempt, bundle } = request
    const [target] = this.sealer.targetsFor([device])
    await this.sealer.renewSession(target, attempt, bundle)
    const shared = isGroup(chat) || isBroadcast(chat)
    if (shared) await keyRing.groupKeys.load([chat])
    else await this.tokens.loadPerson(chat)

    let message = decode(Message, sent)
    const traits = traitsIn(chat, message)
    const groupKey = shared ? keyRing.groupKeys.get(chat) : undefined
    if (groupKey) message = { ...message, ...shareKey(chat, groupKey) }
    else if (isOwn(device, account)) message = copyForOwnDevice(chat, message)
    const envelope = { ...envelopeOf(traits), count: String(attempt) }
    const { nodes, introduces } = await this.sealer.encryptFor(
      [target],
      () => encode(Message, message),
      { envelope }
    )
    if (nodes.length === 0) return

    const { from: to, participant, recipient } = receipt.attrs
    const attributes = {
      id,
      type: traits.type,
      to,
      participant,
      recipient,
      edit: traits.edit,
      t: String(Math.floor(timestamp / 1000)),
      device_fanout: shared ? undefined : 'false'
    }
    const content = [
      ...(nodes[0].content as BinaryNode[]),
      ...this.companions(introduces, traits),
      ...(shared ? [] : this.tokens.nodesFor(chat))
    ]
    // Nobody waits for the acknowledgement: if it is lost, the device asks again.
    this.link.reply(node('message', attributes, content))
    this.link.storage.journal.flush()
  }

  /** Sends something to the phone of this account that is not part of any chat. */
  sendToPhone(message: proto.Message, id?: string): Promise<void> {
    return this.sendToPeer(toUserJid(this.link.account.jid), message, id)
  }

  /** The same, for any device of this account. */
  async sendToPeer(device: string, message: proto.Message, id = createMessageId()): Promise<void> {
    await this.link.addresses.load([device])
    const targets = this.sealer.targetsFor([device])
    await this.sealer.openSessions(targets)
    const { nodes, introduces } = await this.sealer.encryptFor(
      targets,
      () => encode(Message, message),
      { envelope: { v: '2' } }
    )
    const [envelope] = nodes
    if (!envelope) throw new ArgoticError('SEND_FAILED', `The keys of ${device} are not available`)
    const attributes = { id, type: 'text', category: 'peer', to: device, ...urgencyOf(message) }
    await this.link.deliver(
      node('message', attributes, [
        node('meta', { appdata: 'default' }),
        ...(envelope.content as BinaryNode[]),
        ...this.companions(introduces)
      ])
    )
  }

  private depart(message: OutgoingMessage): Promise<Departure> {
    const { chat } = message
    if (isGroup(chat)) return this.sendToGroup(message)
    if (chat === STATUS_JID) {
      return message.message.reactionMessage
        ? this.reactToStatus(message)
        : this.sendStatus(message)
    }
    if (isBroadcast(chat)) {
      throw new ArgoticError('INVALID_ARGUMENT', 'Messages to a list have to be sent one by one')
    }
    return isNewsletter(chat) ? this.sendToChannel(message) : this.sendToPerson(message)
  }

  /**
   * Only waits for the phone of the person. Most people have no other device, and it takes a round
   * trip to know it.
   */
  private async sendToPerson({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { devices } = this.link
    const to = await this.reach(chat)
    const letter = this.letterFor(to, message)
    await this.tokens.loadPerson(to)
    this.log(id, to, letter)
    const targets = this.sealer.targetsFor(this.devicesOf(letter.people))
    const reachable = await this.sealer.reachable(targets)
    const ready = reachable.filter(({ device }) => !this.late.isBehind(to, device))
    const { acknowledgement } = await this.post(id, letter, ready)
    this.tokens.give(to)

    const served = new Set(ready.map(({ device }) => device))
    const finish = () => {
      this.late.add(to, served, () => this.complete(id, letter, served, acknowledgement))
    }
    const isSure = letter.people.every(person => devices.isKnown(person))
    if (isSure && ready.length === targets.length) return { acknowledgement, onMissing: finish }
    finish()
    return { acknowledgement }
  }

  /** Makes sure that the phone of a person can read what is sent, and returns how to name them. */
  private async reach(person: string): Promise<string> {
    const { addresses, devices } = this.link
    await devices.recall([person, this.ownName])
    const known = addresses.lidOf(person)
    if (known && (await this.isReachable(known))) return known
    await this.sealer.discover([person, this.ownName])
    const to = addresses.lidOf(person) ?? person
    if (devices.of(to).length === 0) {
      throw new ArgoticError('NOT_ON_WHATSAPP', `${person} does not have WhatsApp`)
    }
    if (!(await this.isReachable(to))) {
      const everybody = this.devicesOf([to, this.ownName])
      await this.sealer.openSessions(this.sealer.targetsFor(everybody))
    }
    return to
  }

  private async isReachable(device: string): Promise<boolean> {
    return (await this.sealer.reachable(this.sealer.targetsFor([device]))).length > 0
  }

  /** What is not known about somebody is what everybody has: a phone. */
  private devicesOf(people: readonly string[]): string[] {
    const { devices } = this.link
    return people.flatMap(person => {
      const known = devices.of(person)
      return known.length > 0 ? known : [person]
    })
  }

  private letterFor(to: string, message: proto.Message, chat = to): Letter {
    const { account } = this.link
    // Both people must be named in the same way.
    const own = toUserJid(isLid(to) && account.lid ? account.lid : account.jid)
    return {
      people: to === own ? [own] : [to, own],
      traits: traitsOf(message),
      plaintext: encode(Message, message),
      ownCopy: encode(Message, copyForOwnDevice(chat, message))
    }
  }

  /** Encrypts something separately for each device of a person, and a copy for the ones of ours. */
  private seal(
    { traits, plaintext, ownCopy }: Letter,
    targets: readonly Target[]
  ): Promise<Envelopes> {
    const { account } = this.link
    return this.sealer.encryptFor(
      targets,
      device => (isOwn(device, account) ? ownCopy : plaintext),
      { envelope: envelopeOf(traits) }
    )
  }

  /** Hands a message over to the server for some of its devices. */
  private async post(
    id: string,
    letter: Letter,
    targets: readonly Target[],
    extra: Attributes = {}
  ): Promise<{ acknowledgement: Promise<BinaryNode> }> {
    const { addresses } = this.link
    const { people, traits } = letter
    const [to] = people
    const { nodes, introduces } = await this.seal(letter, targets)
    const phone = addresses.phoneOf(to)
    const attributes = {
      id,
      type: traits.type,
      to,
      peer_recipient_pn: isPhone(to) ? undefined : phone,
      peer_recipient_username: phone ? undefined : addresses.usernameOf(to),
      edit: traits.edit,
      ...extra
    }
    const acknowledgement = this.link.deliver(
      node('message', attributes, [
        node('participants', {}, nodes),
        ...this.companions(introduces, traits),
        ...this.tokens.nodesFor(to)
      ])
    )
    return { acknowledgement }
  }

  /** Gives a message to the devices that did not receive it when it left. */
  private async complete(
    id: string,
    letter: Letter,
    served: ReadonlySet<string>,
    acknowledgement: Promise<BinaryNode>
  ): Promise<void> {
    const { people } = letter
    const [to] = people
    const [answer] = await Promise.all([
      acknowledgement.catch(() => undefined),
      this.prepare(people)
    ])
    // Whoever sent the message already knows that it failed.
    if (!answer || answer.attrs.error) return
    const { phash } = answer.attrs
    const isRight = () => phash === hashDevices(this.devicesOf(people))
    if (phash && !isRight() && phash !== this.disputes.get(to)) {
      await this.link.devices.refresh(people)
      await this.prepare(people)
      if (!isRight()) this.disputes.set(to, phash)
    }
    const targets = this.sealer.targetsFor(this.devicesOf(people))
    const missing = targets.filter(({ device }) => !served.has(device))
    const ready = await this.sealer.reachable(missing)
    if (ready.length === 0) return
    const { acknowledgement: last } = await this.post(id, letter, ready, { device_fanout: 'false' })
    const { error } = (await last).attrs
    if (error) {
      const text = `WhatsApp rejected the copies of ${id} for other devices with code ${error}`
      throw new ArgoticError('SEND_FAILED', text)
    }
  }

  private async sendToGroup({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { members } = await this.roster.of(chat)
    const traits = traitsOf(message)
    const sealed = await this.sealForAll(chat, members, message, traits)
    const { devices, envelopes, body } = sealed
    this.log(id, chat, sealed)
    const phash = hashDevices(devices)
    const attributes = {
      id,
      type: traits.type,
      to: chat,
      phash,
      addressing_mode: this.names.addressingOf(chat),
      edit: traits.edit
    }
    const acknowledgement = this.link.deliver(
      node('message', attributes, [
        ...(envelopes.nodes.length > 0 ? [node('participants', {}, envelopes.nodes)] : []),
        ...this.companions(envelopes.introduces, traits),
        body
      ])
    )
    const onMissing = (counted: string) => {
      if (counted === phash || counted === this.disputes.get(chat)) return
      this.disputes.set(chat, counted)
      // If this fails, the server says it again with the next message.
      this.recount(chat, devices, counted).catch(() => this.disputes.delete(chat))
    }
    return { acknowledgement, onMissing }
  }

  /**
   * Finds out who is in a group and which devices they have, and gets the keys of the new ones, so
   * that the next message does not wait for it. They receive this one too, and ask for its key.
   */
  private async recount(group: string, known: readonly string[], phash: string): Promise<void> {
    const { members } = await this.roster.refresh(group)
    await this.link.devices.refresh(members)
    const all = this.readersOf(members)
    if (phash === hashDevices(all)) this.disputes.delete(group)
    const before = new Set(known)
    const missing = all.filter(device => !before.has(device))
    await this.sealer.openSessions(this.sealer.targetsFor(missing))
  }

  /** The server does not know who can see a status, so each one has to name everybody. */
  private async sendStatus({ id, chat, message, recipients }: OutgoingMessage): Promise<Departure> {
    const traits = traitsIn(chat, message)
    const audience = await this.audienceOf(chat, recipients)
    const sealed = await this.sealForAll(chat, audience, message, traits)
    const { people, devices, envelopes, body } = sealed
    this.log(id, chat, sealed)
    const phones = new Set(envelopes.sealed.map(({ device }) => device))
    const informed = people.filter(jid => !phones.has(jid)).map(jid => node('to', { jid }))
    const acknowledgement = this.link.deliver(
      node('message', { id, type: traits.type, to: chat, edit: traits.edit }, [
        node('participants', {}, [...envelopes.nodes, ...informed]),
        ...this.companions(envelopes.introduces, traits),
        body
      ])
    )
    return { acknowledgement, onMissing: counted => this.distrust(people, devices, counted) }
  }

  /**
   * Only the author of a status knows who reacts to it. It is not kept to be sent again, because
   * that would go with the key of the statuses of this account.
   */
  private async reactToStatus({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { account } = this.link
    const author = message.reactionMessage?.key?.participant ?? toUserJid(account.jid)
    const letter = this.letterFor(await this.reach(author), message, chat)
    const { people, traits } = letter
    await this.prepare(people)
    const devices = this.devicesOf(people)
    const { nodes, introduces } = await this.seal(letter, this.sealer.targetsFor(devices))
    const acknowledgement = this.link.deliver(
      node('message', { id, type: traits.type, to: chat, edit: traits.edit }, [
        node('participants', {}, nodes),
        ...this.companions(introduces, traits),
        // Statuses always have the part that is for everybody, even if it is empty.
        node('enc', { v: '2', type: 'skmsg' })
      ])
    )
    return { acknowledgement, onMissing: counted => this.distrust(people, devices, counted) }
  }

  /** The next message asks for the devices of these people again if the server counted others. */
  private distrust(people: readonly string[], devices: readonly string[], counted: string): void {
    if (counted === hashDevices(devices)) return
    for (const person of people) this.link.devices.forget(person)
  }

  /** Encrypts something once for everybody, with a key that each device receives only once. */
  private async sealForAll(
    chat: string,
    people: readonly string[],
    message: proto.Message,
    traits: MessageTraits
  ): Promise<Sealed & { body: BinaryNode }> {
    const { keyRing } = this.link
    await this.sealer.discover(people)
    const all = this.readersOf(people)
    const targets = this.sealer.targetsFor(all)
    const { key, envelopes } = await this.shareGroupKey(chat, targets, traits)
    const plaintext = encode(Message, message)
    const body = key.encrypt(pad(plaintext))
    keyRing.groupKeys.set(chat, key)
    return {
      people,
      devices: all,
      envelopes,
      plaintext,
      body: node('enc', { ...envelopeOf(traits), type: 'skmsg' }, body)
    }
  }

  /** The devices that receive what these people are sent in a group. */
  private readersOf(people: readonly string[]): string[] {
    return people.flatMap(person => this.link.devices.of(person)).filter(jid => !isHosted(jid))
  }

  /** By default, whoever has the key of the statuses because of the previous ones. */
  private async audienceOf(chat: string, recipients?: readonly string[]): Promise<string[]> {
    const { addresses, devices, keyRing } = this.link
    let people = recipients?.map(toJid)
    if (people) {
      await devices.load(people)
      people = people.map(person => addresses.lidOf(person) ?? person)
    } else {
      await keyRing.groupKeyHolders.load([chat])
      people = [...(keyRing.groupKeyHolders.get(chat) ?? [])].map(toUserJid)
      if (people.length === 0) {
        throw new ArgoticError('INVALID_ARGUMENT', 'The people who can see the status are missing')
      }
    }
    return [...new Set([...people, this.ownName])]
  }

  private log(id: string, chat: string, { plaintext: message }: Letter | Sealed): void {
    this.sentLog.add({ id, chat, message, timestamp: this.link.now })
  }

  /** Channels are public, so their messages are not encrypted. */
  private sendToChannel({ id, chat, message, handle }: OutgoingMessage): Promise<Departure> {
    const change = (message.editedMessage?.message ?? message).protocolMessage
    const deleted = change?.type === ProtocolType.Revoke
    const content = change ? change.editedMessage : message
    const traits = traitsOf(content ?? message)
    const attributes = {
      // A change is sent with the id of the message that it changes.
      id: change?.key?.id ?? id,
      type: traits.type,
      to: chat,
      media_id: handle,
      edit: change && (deleted ? CHANNEL_DELETED : CHANNEL_EDITED)
    }
    const plaintext = node(
      'plaintext',
      { mediatype: traits.mediaType },
      content && encode(Message, content)
    )
    const acknowledgement = this.link.deliver(node('message', attributes, [plaintext]))
    return Promise.resolve({ acknowledgement })
  }

  /**
   * Gets the key of this account in a group, and shares it with the devices that do not have it. It
   * is replaced when a device leaves, so that it cannot read what comes next.
   */
  private async shareGroupKey(
    group: string,
    targets: readonly Target[],
    traits: MessageTraits
  ): Promise<{ key: OutgoingSenderKey; envelopes: Envelopes }> {
    const { keyRing } = this.link
    await keyRing.groupKeys.load([group])
    await keyRing.groupKeyHolders.load([group])
    const present = new Set(targets.map(({ address }) => address))
    let key = keyRing.groupKeys.get(group)
    let holders = keyRing.groupKeyHolders.get(group) ?? new Set<string>()
    if (!key || [...holders].some(holder => !present.has(holder))) {
      key = OutgoingSenderKey.create()
      holders = new Set()
    }
    const missing = targets.filter(({ address }) => !holders.has(address))
    if (missing.length === 0) return { key, envelopes: NO_ENVELOPES }

    await this.sealer.openSessions(missing)
    const share = encode(Message, shareKey(group, key))
    const quiet = traits.quiet && group !== STATUS_JID
    const envelopes = await this.sealer.encryptFor(missing, () => share, {
      envelope: envelopeOf({ mediaType: undefined, quiet })
    })
    for (const { address } of envelopes.sealed) holders.add(address)
    keyRing.groupKeyHolders.set(group, holders)
    return { key, envelopes }
  }

  /** What goes along with the encrypted content for everybody. */
  private companions(introduces: boolean, traits?: MessageTraits): BinaryNode[] {
    const { deviceIdentity } = this.link.account
    const nodes: BinaryNode[] = []
    if (introduces && deviceIdentity) nodes.push(node('device-identity', {}, deviceIdentity))
    if (traits?.meta) nodes.push(traits.meta)
    return nodes
  }

  /** Messages of a chat leave in the order they were sent, however long each takes to prepare. */
  private async inTurn<T>(chat: string, run: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(chat)
    const turn = Promise.withResolvers<void>()
    this.turns.set(chat, turn.promise)
    try {
      if (previous) await previous
      return await run()
    } finally {
      turn.resolve()
      if (this.turns.get(chat) === turn.promise) this.turns.delete(chat)
    }
  }

  private get ownName(): string {
    const { jid, lid } = this.link.account
    return toUserJid(lid ?? jid)
  }
}

export function createMessageId(seed: Buffer = randomBytes(9)): string {
  return MESSAGE_ID_PREFIX + seed.toString('hex').toUpperCase()
}

/** The server compares this with its own list, to warn about devices that were left out. */
export function hashDevices(devices: readonly string[]): string {
  const names = devices.map(device => {
    const colon = device.indexOf(':')
    const at = device.indexOf('@')
    return colon === -1
      ? `${device.slice(0, at)}.0:0${device.slice(at)}`
      : `${device.slice(0, colon)}.0${device.slice(colon)}`
  })
  return `2:${sha256(names.sort().join('')).subarray(0, 6).toString('base64')}`
}

/** Our other devices receive a copy that says where the message was sent. */
function copyForOwnDevice(chat: string, message: proto.Message): proto.Message {
  const { messageContextInfo, ...content } = message
  return { deviceSentMessage: { destinationJid: chat, message: content }, messageContextInfo }
}

/** A status also says which of the privacy settings its audience comes from. */
function traitsIn(chat: string, message: proto.Message): MessageTraits {
  const traits = traitsOf(message)
  if (chat !== STATUS_JID) return traits
  const meta = node('meta', { ...traits.meta?.attrs, status_setting: 'contacts' })
  return { ...traits, meta }
}

/** Phones sleep most of the time, and what they are asked for has to wake them up. */
function urgencyOf({ protocolMessage }: proto.Message): Attributes {
  if (protocolMessage?.type === ProtocolType.AppStateKeyRequest) return { push_priority: 'high' }
  if (protocolMessage?.type !== ProtocolType.PeerDataRequest) return {}
  const { peerDataOperationRequestType: request } =
    protocolMessage.peerDataOperationRequestMessage ?? {}
  return {
    push_priority: 'high_force',
    privacy_sensitive: request === PeerRequest.HistoryOnDemand ? '1' : undefined
  }
}

function shareKey(group: string, key: OutgoingSenderKey): proto.Message {
  return {
    senderKeyDistributionMessage: {
      groupId: group,
      axolotlSenderKeyDistributionMessage: key.distribution()
    }
  }
}

function envelopeOf({ mediaType, quiet }: Pick<MessageTraits, 'mediaType' | 'quiet'>): Attributes {
  return { v: '2', mediatype: mediaType, 'decrypt-fail': quiet ? 'hide' : undefined }
}
