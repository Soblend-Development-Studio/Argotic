import { EventEmitter } from 'node:events'
import { Calls } from '../account/calls.ts'
import { Chats } from '../account/chats.ts'
import { Contacts, type BusinessProfile, type OpeningHours } from '../account/contacts.ts'
import type { AccountEvents } from '../account/events.ts'
import { Presence } from '../account/presence.ts'
import { SettingsReader } from '../account/settings-reader.ts'
import { saveSettings } from '../account/settings.ts'
import { AppState } from '../app-state/app-state.ts'
import { nameOf } from '../app-state/keys.ts'
import { Server, deviceOf, formatJid } from '../binary/jid.ts'
import { node, type BinaryNode } from '../binary/node.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import { GroupDirectory } from '../groups/directory.ts'
import { Groups } from '../groups/groups.ts'
import type { RemoteFile } from '../media/file.ts'
import { Media } from '../media/media.ts'
import { WireNames } from '../messages/addressing.ts'
import type { Emit, EventAnswer, MessagingEvents } from '../messages/events.ts'
import type { Link, LinkAccount } from '../messages/link.ts'
import { Message, type MessageRef } from '../messages/message.ts'
import { directly } from '../messages/dispatcher.ts'
import { Messenger } from '../messages/messenger.ts'
import { createMessageId } from '../messages/outbox.ts'
import type { OutgoingContent, OutgoingText, SendOptions } from '../messages/outgoing.ts'
import { publicJid } from '../messages/person.ts'
import { PeerRequest, ProtocolType } from '../messages/traits.ts'
import type { proto } from '../proto/index.ts'
import { AddressBook } from '../session/addresses.ts'
import { createCredentials, type Credentials } from '../session/credentials.ts'
import { DeviceDirectory } from '../session/devices.ts'
import { issueBundle } from '../session/prekeys.ts'
import type { Query } from '../session/queries.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { Ask } from '../session/usync.ts'
import { KeyRing } from '../signal/keyring.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import { memoryStore } from '../store/memory.ts'
import { SessionStore } from '../store/session-store.ts'
import { PhoneArchive } from './archive.ts'
import type { MockChannel } from './channel.ts'
import type { Endpoint, LinkedDevice } from './device.ts'
import { rosterOf, type MockGroup } from './group.ts'
import { writeEarlier, writeHistory } from './history.ts'

const MAX_UNREAD_EVENTS = 1000
/** Device zero, first epoch. */
const STATE_KEY_ID = Buffer.from('000000000001', 'hex')
const PRIVACY_SETTINGS = [
  'calladd',
  'groupadd',
  'last',
  'messages',
  'online',
  'profile',
  'readreceipts',
  'status'
]

export interface PhoneHost {
  /** Links the client that shows this QR code. */
  link(phone: MockPhone, qr: string): Promise<void>
  /** Links the client that asked for this pairing code. */
  linkWithCode(phone: MockPhone, code: string): Promise<void>
  /** Unlinks every client of this phone. */
  unlink(phone: MockPhone): void
  /** Handles what this phone sends, and returns its acknowledgement if it has one. */
  route(stanza: BinaryNode, phone: MockPhone): BinaryNode | undefined
  answer(query: Query, phone: MockPhone): BinaryNode
  findGroup(jid: string): MockGroup | undefined
  /** Tells everybody that this phone has another picture. */
  notifyPicture(phone: MockPhone, author: MockPhone): void
  notifyAbout(phone: MockPhone): void
  /** Answers a client that could not download the file of a message. */
  notifyReupload(phone: MockPhone, messageId: string, answer: BinaryNode[]): void
  /** Uploads again a file that expired, and returns its new path. */
  restoreFile(directPath: string): string | undefined
  /** Uploads something for the clients of a phone that is not the file of any message. */
  keepFile(kind: RemoteFile['kind'], contents: Buffer): RemoteFile
}

export interface PhoneProfile {
  number: string
  lid: string
  name: string
  username: string | undefined
}

/** What a business says about itself. */
export interface MockBusiness extends Partial<
  Pick<BusinessProfile, 'address' | 'categories' | 'description' | 'email' | 'websites'>
> {
  name: string
  hours?: { timeZone: string; days: Pick<OpeningHours, 'closes' | 'day' | 'opens'>[] }
}

type PhoneEvents = AccountEvents & MessagingEvents
type EventName = keyof PhoneEvents
type EventOf<Name extends EventName> = PhoneEvents[Name][0]

/** The simulator has no store or network that can fail, so any error is a bug worth stopping for. */
function rethrow(error: unknown): never {
  throw error
}

/** The WhatsApp of a person: a phone with its own keys, and the clients linked to it. */
export class MockPhone extends EventEmitter<PhoneEvents> {
  readonly number: string
  /** The name that people without this number in their contacts see. */
  name: string
  /** With one, others know this person by it and WhatsApp hides the number from them. */
  username: string | undefined
  readonly jid: string
  readonly lid: string
  /** @internal */
  readonly devices = new Map<number, LinkedDevice>()
  /** Who can do what, with the names and the values that the protocol gives to each setting. */
  readonly privacy = new Map(PRIVACY_SETTINGS.map(name => [name, 'all']))
  readonly blocked = new Set<MockPhone>()
  /** Text that others see under the name. */
  about = 'Hey there! I am using WhatsApp.'
  /** Identifier of the picture. */
  picture: string | undefined
  /** Only if the account is of a business. */
  business: MockBusiness | undefined
  /** Seconds that messages last in new chats. */
  defaultTimer = 0
  /** Says when this person is online or typing. */
  readonly presence: Presence
  /** Pins, mutes, archives… as the user would do on the phone. */
  readonly chats: Chats
  readonly contacts: Contacts
  readonly media: Media
  /** @internal */
  readonly credentials: Credentials = createCredentials()
  /** @internal */
  readonly keyRing: KeyRing
  private readonly host: PhoneHost
  private readonly storage: SessionStore
  private readonly messenger: Messenger
  private readonly calls: Calls
  private readonly state: AppState
  private readonly stateKey = randomBytes(32)
  private readonly contactSalt = randomBytes(32)
  private readonly addresses: AddressBook
  private readonly deviceLists: DeviceDirectory
  private introduction: Promise<void> | undefined
  private readonly archive = new PhoneArchive()
  /** The newest message that the phone had when each client was linked. */
  private readonly boundaries = new Map<number, number>()
  /** Events that nobody has asked for with `next`. */
  private readonly unread = new Map<EventName, unknown[]>()
  private readonly waiting = new Map<EventName, ((event: unknown) => void)[]>()

  /** @internal */
  constructor(profile: PhoneProfile, host: PhoneHost) {
    super()
    this.number = profile.number
    this.name = profile.name
    this.username = profile.username
    this.jid = formatJid(profile.number, Server.User)
    this.lid = formatJid(profile.lid, Server.Lid)
    this.host = host
    this.storage = new SessionStore(memoryStore(), 'phone', { onError: rethrow })
    this.keyRing = new KeyRing(this.storage, {
      identity: () => this.credentials.identity,
      signedPreKey: () => this.credentials.signedPreKey,
      onIdentityChange: () => undefined
    })
    this.addresses = new AddressBook(this.storage)
    this.addresses.learn(this.jid, this.lid)
    const ask = (query: Query) =>
      new Promise<BinaryNode>(resolve => resolve(host.answer(query, this)))
    this.deviceLists = new DeviceDirectory(this.storage, this.addresses, ask)
    const link = this.createLink(ask)
    const names = new WireNames(link.addresses)
    const emit: Emit<PhoneEvents> = (name, event) => {
      if (event instanceof Message) this.archive.keep(event)
      this.keep(name, event)
      // The types of the emitter cannot follow that the name and the event go together.
      ;(this as EventEmitter).emit(name, event)
    }
    this.media = new Media(link.ask, { isSecure: false })
    this.messenger = new Messenger(link, {
      names,
      emit,
      dispatcher: directly,
      media: this.media,
      onPeerMessage: (request, { id, origin }) => {
        this.answerPeer(request, id, origin.sender)
          .then(answer => answer && this.tellDevice(origin.sender, answer))
          .catch(rethrow)
      },
      onError: rethrow,
      roster: rosterOf(host, link.addresses, names),
      sharesReads: () => Promise.resolve(this.privacy.get('readreceipts') !== 'none')
    })
    const { outbox, receipts, tokens } = this.messenger
    this.presence = new Presence(link, { tokens, receipts, emit })
    this.calls = new Calls(link, emit)
    receipts.online = true
    const reader = new SettingsReader(link, { tokens, presence: this.presence, emit })
    this.state = new AppState(link, {
      media: this.media,
      outbox,
      announce: (changes, isInitial) => reader.read(changes, isInitial),
      onError: rethrow
    })
    this.storage.journal.put('app-state-key', nameOf(STATE_KEY_ID), this.stateKey)
    this.storage.journal.flush()
    const { state, messenger } = this
    const directory = new GroupDirectory(link, { names, emit: () => undefined })
    const groups = new Groups(link, directory, tokens)
    this.chats = new Chats(link, { state, names, messenger, groups })
    this.contacts = new Contacts(link, { tokens, state })
    // There is nothing yet, and knowing it is what makes everything that comes next a change.
    void state.refresh()
  }

  /**
   * The address by phone number, unless it is hidden from the others.
   * @internal
   */
  get shownJid(): string | undefined {
    return this.username ? undefined : this.jid
  }

  /** Scans the QR code of a client, and resolves when it is linked. */
  scan(qr: string): Promise<void> {
    return this.host.link(this, qr)
  }

  /** Types the pairing code of a client, and resolves when it is linked. */
  enterCode(code: string): Promise<void> {
    return this.host.linkWithCode(this, code)
  }

  /** Unlinks every client, as if the user did it from the list of linked devices. */
  unlinkDevices(): void {
    this.host.unlink(this)
  }

  /** `chat` is another phone, a group, a channel, or the address of any of them. */
  async send(
    chat: MockChannel | MockGroup | MockPhone | string,
    content: OutgoingContent,
    options?: SendOptions
  ): Promise<Message> {
    const to = typeof chat === 'string' ? chat : chat.jid
    const message = await this.messenger.send(to, content, options)
    this.archive.keep(message)
    return message
  }

  react(target: MessageRef, emoji: string): Promise<void> {
    return this.messenger.react(target, emoji)
  }

  edit(target: MessageRef, content: OutgoingText | string): Promise<void> {
    return this.messenger.edit(target, content)
  }

  delete(target: MessageRef): Promise<void> {
    return this.messenger.delete(target)
  }

  vote(poll: MessageRef, options: readonly string[]): Promise<void> {
    return this.messenger.vote(poll, options)
  }

  answerEvent(event: MessageRef, answer: EventAnswer, extraGuests?: number): Promise<void> {
    return this.messenger.answerEvent(event, answer, extraGuests)
  }

  markRead(...messages: MessageRef[]): Promise<void> {
    return this.messenger.markRead(...messages)
  }

  /** Starts a call, and returns its id. The answer arrives as a `call` event. */
  call(person: MockPhone, { video = false }: { video?: boolean } = {}): string {
    const id = createMessageId()
    this.tellCall(person, id, 'offer', video ? [node('video')] : [])
    return id
  }

  hangUp(person: MockPhone, callId: string): void {
    this.tellCall(person, callId, 'terminate')
  }

  async setName(name: string): Promise<void> {
    this.name = name
    await saveSettings(this.state, [
      { name: 'setting_pushName', value: { pushNameSetting: { name } } }
    ])
  }

  setAbout(text: string): void {
    this.about = text
    this.host.notifyAbout(this)
  }

  changePicture(isSet: boolean): void {
    this.picture = isSet ? String(Date.now()) : undefined
    this.host.notifyPicture(this, this)
  }

  /**
   * Resolves with the next event of a kind. The ones that have already happened count too, so it
   * does not matter whether the bot answers before or after calling this.
   */
  next<Name extends EventName>(name: Name, timeoutMs = 5000): Promise<EventOf<Name>> {
    const ready = this.unread.get(name)?.shift()
    if (ready) return Promise.resolve(ready as EventOf<Name>)
    return new Promise((resolve, reject) => {
      const waiters = this.waiting.get(name) ?? []
      this.waiting.set(name, waiters)
      const waiter = (event: unknown) => {
        clearTimeout(timer)
        resolve(event as EventOf<Name>)
      }
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1)
        const text = `${this.name} received no "${name}" in ${timeoutMs} ms`
        reject(new ArgoticError('QUERY_TIMEOUT', text))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }

  /**
   * Gives a client that was just linked what it needs to know about the account.
   * @internal
   */
  async welcome(device: Endpoint): Promise<void> {
    this.introduction ??= this.setName(this.name)
    await this.introduction
    await this.tellDevice(device.jid, this.shareStateKey())
    this.boundaries.set(deviceOf(device.jid), this.archive.last)
    const parts = writeHistory({
      messages: this.archive.all,
      describe: chat => this.describeChat(chat),
      contactSalt: this.contactSalt,
      upload: contents => this.host.keepFile('history', contents)
    })
    for await (const part of parts) {
      await this.tellDevice(device.jid, {
        type: ProtocolType.HistorySync,
        historySyncNotification: part
      })
    }
  }

  /**
   * Keys to start a session with the phone itself.
   * @internal
   */
  takeBundle(): PreKeyBundle {
    const bundle = issueBundle(this.credentials, this.keyRing)
    this.storage.journal.flush()
    return bundle
  }

  /**
   * Receives something from the server.
   * @internal
   */
  deliver(stanza: BinaryNode): void {
    setImmediate(() => {
      const { calls, messenger, presence, state } = this
      if (stanza.attrs.type === 'server-error') {
        const answer = this.archive.answerLostFile(stanza, path => this.host.restoreFile(path))
        this.host.notifyReupload(this, stanza.attrs.id!, answer)
        return
      }
      const notices: Record<string, StanzaHandler | undefined> = {
        devices: { process: ({ attrs }) => this.deviceLists.forget(attrs.from!) },
        server_sync: state
      }
      const handlers: Record<string, StanzaHandler | undefined> = {
        call: calls,
        chatstate: presence,
        message: messenger.inbox,
        notification: notices[stanza.attrs.type ?? ''],
        presence,
        receipt: messenger.receipts,
        status: messenger.inbox
      }
      const handler = handlers[stanza.tag]
      if (!handler) return
      // Everything is in memory, so there is never anything to wait for.
      void handler.prepare?.([stanza])
      void handler.process(stanza)
      this.storage.journal.flush()
    })
  }

  private createLink(ask: Ask): Link {
    const { host, keyRing, storage, addresses, deviceLists: devices, jid, lid } = this
    const readName = () => this.name
    const account: LinkAccount = {
      jid,
      lid,
      get name() {
        return readName()
      }
    }
    return {
      account,
      addresses,
      ask,
      devices,
      keyRing,
      storage,
      get now() {
        return Date.now()
      },
      send: stanza => void host.route(stanza, this),
      reply: stanza => storage.journal.afterCommit(() => host.route(stanza, this)),
      deliver: stanza => {
        storage.journal.flush()
        return Promise.resolve(host.route(stanza, this)!)
      },
      // The server does not deliver again what it sends to a phone.
      acknowledge: () => undefined,
      rename: name => (this.name = name),
      issueBundle: () => issueBundle(this.credentials, keyRing)
    }
  }

  /** Sends something to a client of this phone that is not part of any chat. */
  private tellDevice(device: string, message: proto.Message.ProtocolMessage): Promise<void> {
    return this.messenger.outbox.sendToPeer(device, { protocolMessage: message })
  }

  /** Returns undefined when it is something that a phone would not answer. */
  private async answerPeer(
    { type, peerDataOperationRequestMessage: wanted }: proto.Message.ProtocolMessage,
    id: string,
    device: string
  ): Promise<proto.Message.ProtocolMessage | undefined> {
    if (type === ProtocolType.AppStateKeyRequest) return this.shareStateKey()
    switch (wanted?.peerDataOperationRequestType) {
      case PeerRequest.MessageResend:
        return this.archive.resend(wanted, id)
      case PeerRequest.HistoryOnDemand: {
        const source = {
          messages: this.archive.all,
          describe: (chat: string) => this.describeChat(chat)
        }
        const part = await writeEarlier(source, {
          id,
          question: wanted.historySyncOnDemandRequest ?? {},
          boundary: this.boundaries.get(deviceOf(device)) ?? 0
        })
        return part && { type: ProtocolType.HistorySync, historySyncNotification: part }
      }
      default:
        return undefined
    }
  }

  private async describeChat(chat: string): Promise<proto.Conversation> {
    const { addresses } = this
    await addresses.load([chat])
    return {
      id: publicJid(addresses, chat),
      name: this.host.findGroup(chat)?.subject,
      pnJid: addresses.phoneOf(chat),
      lidJid: addresses.lidOf(chat),
      username: addresses.usernameOf(chat),
      ephemeralExpiration: await this.messenger.timerOf(chat)
    }
  }

  private shareStateKey(): proto.Message.ProtocolMessage {
    const { stateKey: keyData } = this
    const key = { keyId: { keyId: STATE_KEY_ID }, keyData: { keyData, timestamp: Date.now() } }
    return { type: ProtocolType.AppStateKeyShare, appStateSyncKeyShare: { keys: [key] } }
  }

  private tellCall(
    person: MockPhone,
    id: string,
    action: 'offer' | 'terminate',
    content: BinaryNode[] = []
  ): void {
    const attributes = {
      'call-id': id,
      'call-creator': this.lid,
      caller_pn: this.shownJid,
      username: this.username
    }
    const stanza = node('call', { id: createMessageId(), to: person.jid }, [
      node(action, attributes, content)
    ])
    this.host.route(stanza, this)
  }

  private keep(name: EventName, event: unknown): void {
    const waiter = this.waiting.get(name)?.shift()
    if (waiter) {
      waiter(event)
      return
    }
    const unread = this.unread.get(name) ?? []
    this.unread.set(name, unread)
    unread.push(event)
    if (unread.length > MAX_UNREAD_EVENTS) unread.shift()
  }
}
