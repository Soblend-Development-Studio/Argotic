import { setImmediate as nextTurn } from 'node:timers/promises'
import {
  STATUS_JID,
  isBroadcast,
  isGroup,
  isLid,
  isNewsletter,
  isPhone,
  serverOf,
  toJid,
  toUserJid
} from '../binary/jid.ts'
import { node, type Attributes, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { randomBytes, sha256 } from '../crypto/primitives.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import { Message, decode, encode, type proto } from '../proto/index.ts'
import { fetchBundles } from '../session/prekeys.ts'
import { OutgoingSenderKey } from '../signal/sender-key.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { WireNames } from './addressing.ts'
import type { Link } from './link.ts'
import { isOwn } from './origin.ts'
import { pad } from './padding.ts'
import type { SentEntry, SentLog } from './sent-log.ts'
import { loadSessions } from './signal-sessions.ts'
import { PeerRequest, ProtocolType, traitsOf, type MessageTraits } from './traits.ts'
import type { TrustTokens } from './trust-tokens.ts'

/** Encrypting for a device takes up to half a millisecond when its session has to be started. */
const DEVICES_PER_TURN = 16
const RESTART_INTERVAL_MS = 3_600_000
const MAX_RESTARTS_REMEMBERED = 256
const MESSAGE_ID_PREFIX = '3EB0'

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
  forget(group: string): void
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

export interface ResendRequest {
  receipt: BinaryNode
  device: string
  attempt: number
  bundle: PreKeyBundle | undefined
}

/** A message that is on its way to the server. */
interface Departure {
  acknowledgement: Promise<BinaryNode>
  people: readonly string[]
  /** Every device that should have received a copy, including this one. */
  devices: readonly string[]
}

/** A device and the name of the session with it. */
interface Target {
  device: string
  address: string
}

interface Envelopes {
  nodes: BinaryNode[]
  sealed: Target[]
  /** Somebody will start a session with this message and needs to know who we are. */
  introduces: boolean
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
  private readonly turns = new Map<string, Promise<void>>()
  private readonly restarts = new BoundedMap<number>(MAX_RESTARTS_REMEMBERED)

  constructor(
    link: Link,
    parts: { names: WireNames; roster: Roster; sentLog: SentLog; tokens: TrustTokens }
  ) {
    this.link = link
    this.names = parts.names
    this.roster = parts.roster
    this.sentLog = parts.sentLog
    this.tokens = parts.tokens
  }

  /**
   * Gets the keys that are missing to write to these people, which saves two round trips to the
   * first message. Every message also carries a copy for the other devices of this account.
   */
  async prepare(people: readonly string[] = []): Promise<void> {
    const { account, devices } = this.link
    const everybody = new Set([...people, toUserJid(account.lid ?? account.jid)])
    await devices.load([...everybody])
    const targets = [...everybody].flatMap(person => devices.of(person))
    await this.openSessions(this.targetsFor(targets.filter(device => !this.isThisDevice(device))))
  }

  /** Resolves when the server has the message. */
  async send(message: OutgoingMessage): Promise<Delivery> {
    const { chat, onDeparture } = message
    const { acknowledgement, people, devices } = await this.inTurn(chat, () => this.depart(message))
    if (onDeparture) this.link.storage.journal.afterCommit(onDeparture)
    this.link.storage.journal.flush()
    const { t, error, phash, server_id: serverId } = (await acknowledgement).attrs
    if (error) {
      throw new ArgoticError('SEND_FAILED', `WhatsApp rejected the message with code ${error}`, {
        cause: new QueryError(Number(error), '')
      })
    }
    if (phash && phash !== hashDevices(devices)) {
      // The server counted other devices, so our lists are out of date.
      this.roster.forget(chat)
      for (const person of people) this.link.devices.forget(person)
    }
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
    const [target] = this.targetsFor([device])
    await this.renewSession(target, attempt, bundle)
    const shared = isGroup(chat) || isBroadcast(chat)
    if (shared) await keyRing.groupKeys.load([chat])
    else await this.tokens.loadPerson(chat)

    let message = decode(Message, sent)
    const traits = traitsIn(chat, message)
    const groupKey = shared ? keyRing.groupKeys.get(chat) : undefined
    if (groupKey) message = { ...message, ...shareKey(chat, groupKey) }
    else if (isOwn(device, account)) message = copyForOwnDevice(chat, message)
    const envelope = { ...envelopeOf(traits), count: String(attempt) }
    const { nodes, introduces } = await this.encryptFor([target], () => encode(Message, message), {
      envelope
    })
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
    const targets = this.targetsFor([device])
    await this.openSessions(targets)
    const { nodes, introduces } = await this.encryptFor(targets, () => encode(Message, message), {
      envelope: { v: '2' }
    })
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

  private async sendToPerson({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { addresses } = this.link
    const traits = traitsOf(message)
    const sealed = await this.sealForPerson(chat, message, traits)
    const { people, devices, envelopes } = sealed
    const [to] = people
    await this.tokens.loadPerson(to)
    this.log(id, to, sealed)
    const phone = addresses.phoneOf(to)
    const attributes = {
      id,
      type: traits.type,
      to,
      peer_recipient_pn: isPhone(to) ? undefined : phone,
      peer_recipient_username: phone ? undefined : addresses.usernameOf(to),
      edit: traits.edit
    }
    const acknowledgement = this.link.deliver(
      node('message', attributes, [
        node('participants', {}, envelopes.nodes),
        ...this.companions(envelopes.introduces, traits),
        ...this.tokens.nodesFor(to)
      ])
    )
    this.tokens.give(to)
    return { acknowledgement, people, devices }
  }

  private async sendToGroup({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { members } = await this.roster.of(chat)
    const traits = traitsOf(message)
    const sealed = await this.sealForAll(chat, members, message, traits)
    const { people, devices, envelopes, body } = sealed
    this.log(id, chat, sealed)
    const attributes = {
      id,
      type: traits.type,
      to: chat,
      phash: hashDevices(devices),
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
    return { acknowledgement, people, devices }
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
    return { acknowledgement, people, devices }
  }

  /**
   * Only the author of a status knows who reacts to it. It is not kept to be sent again, because
   * that would go with the key of the statuses of this account.
   */
  private async reactToStatus({ id, chat, message }: OutgoingMessage): Promise<Departure> {
    const { account } = this.link
    const author = message.reactionMessage?.key?.participant ?? toUserJid(account.jid)
    const traits = traitsOf(message)
    const { people, devices, envelopes } = await this.sealForPerson(author, message, traits, chat)
    const acknowledgement = this.link.deliver(
      node('message', { id, type: traits.type, to: chat, edit: traits.edit }, [
        node('participants', {}, envelopes.nodes),
        ...this.companions(envelopes.introduces, traits),
        // Statuses always have the part that is for everybody, even if it is empty.
        node('enc', { v: '2', type: 'skmsg' })
      ])
    )
    return { acknowledgement, people, devices }
  }

  /** Encrypts something separately for each device of a person, and a copy for the ones of ours. */
  private async sealForPerson(
    person: string,
    message: proto.Message,
    traits: MessageTraits,
    chat?: string
  ): Promise<Sealed> {
    const { account, addresses, devices } = this.link
    await devices.load([person, toUserJid(account.jid)])
    const to = addresses.lidOf(person) ?? person
    // Both people must be named in the same way.
    const own = toUserJid(isLid(to) && account.lid ? account.lid : account.jid)
    const theirs = devices.of(to)
    if (theirs.length === 0) {
      throw new ArgoticError('NOT_ON_WHATSAPP', `${person} does not have WhatsApp`)
    }
    const all = to === own ? theirs : [...theirs, ...devices.of(own)]
    const targets = this.targetsFor(all.filter(device => !this.isThisDevice(device)))
    await this.openSessions(targets)
    const plaintext = encode(Message, message)
    const copy = encode(Message, copyForOwnDevice(chat ?? to, message))
    const envelopes = await this.encryptFor(
      targets,
      device => (isOwn(device, account) ? copy : plaintext),
      { envelope: envelopeOf(traits) }
    )
    return { people: [to, own], devices: all, envelopes, plaintext }
  }

  /** Encrypts something once for everybody, with a key that each device receives only once. */
  private async sealForAll(
    chat: string,
    people: readonly string[],
    message: proto.Message,
    traits: MessageTraits
  ): Promise<Sealed & { body: BinaryNode }> {
    const { devices, keyRing } = this.link
    await devices.load(people)
    const all = people.flatMap(person => devices.of(person)).filter(device => !isHosted(device))
    const targets = this.targetsFor(all.filter(device => !this.isThisDevice(device)))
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

  /** By default, whoever has the key of the statuses because of the previous ones. */
  private async audienceOf(chat: string, recipients?: readonly string[]): Promise<string[]> {
    const { account, addresses, devices, keyRing } = this.link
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
    return [...new Set([...people, toUserJid(account.lid ?? account.jid)])]
  }

  private log(id: string, chat: string, { plaintext: message }: Sealed): void {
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
    return Promise.resolve({ acknowledgement, people: [], devices: [] })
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

    await this.openSessions(missing)
    const share = encode(Message, shareKey(group, key))
    const quiet = traits.quiet && group !== STATUS_JID
    const envelopes = await this.encryptFor(missing, () => share, {
      envelope: envelopeOf({ mediaType: undefined, quiet })
    })
    for (const { address } of envelopes.sealed) holders.add(address)
    keyRing.groupKeyHolders.set(group, holders)
    return { key, envelopes }
  }

  /** Devices without a session, because they published no keys, are left out. */
  private async encryptFor(
    targets: readonly Target[],
    plaintextFor: (device: string) => Uint8Array,
    { envelope }: { envelope: Attributes }
  ): Promise<Envelopes> {
    const { keyRing } = this.link
    const envelopes: Envelopes = { nodes: [], sealed: [], introduces: false }
    for (let start = 0; start < targets.length; start += DEVICES_PER_TURN) {
      if (start > 0) await nextTurn()
      const part = targets.slice(start, start + DEVICES_PER_TURN)
      await keyRing.sessions.load(part.map(({ address }) => address))
      for (const target of part) {
        const { device, address } = target
        if (!keyRing.sessions.get(address)) continue
        const { type, body } = keyRing.encrypt(address, pad(plaintextFor(device)))
        envelopes.introduces ||= type === 'pkmsg'
        envelopes.nodes.push(
          node('to', { jid: device }, [node('enc', { ...envelope, type }, body)])
        )
        envelopes.sealed.push(target)
      }
    }
    return envelopes
  }

  /** What goes along with the encrypted content for everybody. */
  private companions(introduces: boolean, traits?: MessageTraits): BinaryNode[] {
    const { deviceIdentity } = this.link.account
    const nodes: BinaryNode[] = []
    if (introduces && deviceIdentity) nodes.push(node('device-identity', {}, deviceIdentity))
    if (traits?.meta) nodes.push(traits.meta)
    return nodes
  }

  /** The owners of the devices must be loaded in the address book. */
  private targetsFor(devices: readonly string[]): Target[] {
    const { addresses } = this.link
    return devices.map(device => ({ device, address: addresses.signalAddress(device) }))
  }

  /** Starts a session with every device that does not have one. */
  private async openSessions(targets: readonly Target[]): Promise<void> {
    const { keyRing, ask } = this.link
    await loadSessions(
      this.link,
      targets.map(({ device }) => device)
    )
    const strangers = targets.filter(({ address }) => !keyRing.sessions.get(address))
    if (strangers.length === 0) return
    const bundles = await fetchBundles(
      ask,
      strangers.map(({ device }) => device)
    )
    let started = 0
    for (const { device, address } of strangers) {
      const bundle = bundles.get(device)
      if (!bundle) continue
      if (++started % DEVICES_PER_TURN === 0) await nextTurn()
      keyRing.start(address, bundle)
    }
  }

  private async renewSession(
    target: Target,
    attempt: number,
    bundle: PreKeyBundle | undefined
  ): Promise<void> {
    const { keyRing } = this.link
    const { address } = target
    await keyRing.sessions.load([address])
    if (bundle) {
      keyRing.start(address, bundle)
      return
    }
    const restartedAt = this.restarts.get(address) ?? 0
    if (attempt > 1 && Date.now() - restartedAt > RESTART_INTERVAL_MS) {
      this.restarts.set(address, Date.now())
      keyRing.sessions.delete(address)
    }
    await this.openSessions([target])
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

  private isThisDevice(device: string): boolean {
    const { jid, lid } = this.link.account
    return device === jid || device === lid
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

function isHosted(device: string): boolean {
  return serverOf(device).startsWith('hosted')
}
