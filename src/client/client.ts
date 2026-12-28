import { EventEmitter } from 'node:events'
import { inspect } from 'node:util'
import type { Blocklist } from '../account/blocklist.ts'
import type { Calls } from '../account/calls.ts'
import type { Chats } from '../account/chats.ts'
import type { Contacts } from '../account/contacts.ts'
import type { Presence } from '../account/presence.ts'
import type { Privacy } from '../account/privacy.ts'
import type { Profile } from '../account/profile.ts'
import { toJid, toUserJid, userOf } from '../binary/jid.ts'
import type { BinaryNode } from '../binary/node.ts'
import type { Channels } from '../channels/channels.ts'
import { ArgoticError } from '../errors.ts'
import type { Communities } from '../groups/communities.ts'
import type { Groups } from '../groups/groups.ts'
import type { History, HistoryPart } from '../history/history.ts'
import type { Media } from '../media/media.ts'
import type { Emit, EventAnswer } from '../messages/events.ts'
import type { Message, MessageRef } from '../messages/message.ts'
import type { Messenger } from '../messages/messenger.ts'
import type { AlbumItem, OutgoingContent, OutgoingText, SendOptions } from '../messages/outgoing.ts'
import { personOf } from '../messages/person.ts'
import type { Account } from '../session/credentials.ts'
import type { Query } from '../session/queries.ts'
import { Session, type ConnectionState } from '../session/session.ts'
import { joinWaits } from '../store/waits.ts'
import { eventTraces } from '../telemetry/traces.ts'
import type { ClientEvents, OwnAccount } from './events.ts'
import { Features } from './features.ts'
import { runMiddleware, type Middleware } from './middleware.ts'
import { resolveOptions, type ClientOptions } from './options.ts'
import type { Plugin } from './plugin.ts'
import { SendQueue } from './send-queue.ts'
import { Statuses } from './statuses.ts'

type Listener = (...args: unknown[]) => unknown
type EventName = keyof ClientEvents

/** A device linked to a WhatsApp account. */
export class Client extends EventEmitter<ClientEvents> {
  /** Name of the session in the store. */
  readonly name: string
  readonly groups: Groups
  readonly communities: Communities
  readonly channels: Channels
  readonly statuses: Statuses
  readonly chats: Chats
  readonly contacts: Contacts
  readonly calls: Calls
  readonly presence: Presence
  readonly profile: Profile
  readonly privacy: Privacy
  readonly blocklist: Blocklist
  readonly history: History
  readonly media: Media
  readonly #session: Session
  readonly #queue: SendQueue
  readonly #features: Features
  readonly #messenger: Messenger
  readonly #plugins = new Map<string, Promise<void>>()
  #middleware: readonly Middleware[] = []
  #state: ConnectionState = { status: 'closed', reason: undefined }

  constructor(options: ClientOptions) {
    super()
    const { session, queue, media, converter, isOnline, wantsHistory } = resolveOptions(options)
    this.name = session.name
    this.#session = new Session(session, {
      onConnection: state => this.#follow(state),
      onQr: code => this.#announce('qr', code),
      onPaired: account => this.#announce('paired', describe(account)),
      onCaughtUp: () => this.#announce('caughtUp'),
      onDirty: subject => this.#features.refresh(subject),
      onIdentityChange: address =>
        this.#announce('identity', personOf(this.#session.addresses, address)),
      onError: error => this.#fail(error)
    })
    this.#queue = new SendQueue(this.#session, queue)
    this.#features = new Features(this.#session, {
      media,
      converter,
      dispatcher: this.#queue,
      emit: this.#announce,
      onHistory: wantsHistory && (part => this.#handOver(part)),
      onError: cause => {
        // What a lost connection interrupts is done again on the next one.
        const isInterrupted = cause instanceof ArgoticError && cause.code === 'CONNECTION_CLOSED'
        if (!isInterrupted) this.#fail(cause)
      }
    })
    const { messenger } = this.#features
    messenger.receipts.online = isOnline
    this.#messenger = messenger
    this.statuses = new Statuses(messenger)
    this.groups = this.#features.groups
    this.communities = this.#features.communities
    this.channels = this.#features.channels
    this.chats = this.#features.chats
    this.contacts = this.#features.contacts
    this.calls = this.#features.calls
    this.presence = this.#features.presence
    this.profile = this.#features.profile
    this.privacy = this.#features.privacy
    this.blocklist = this.#features.blocklist
    this.history = this.#features.history
    this.media = this.#features.media
  }

  get connection(): ConnectionState {
    return this.#state
  }

  /** The account that the client is linked to. Undefined until it is linked and connected. */
  get account(): OwnAccount | undefined {
    return this.#session.isPaired ? describe(this.#session.account) : undefined
  }

  /**
   * Connects, and stays connected until `close`. Resolves when messages can be sent, which the first
   * time is after somebody links the client. Rejects if it can no longer be connected.
   */
  async connect(): Promise<void> {
    await this.#prepare()
    await this.#session.start()
  }

  /**
   * Closes the connection. What was waiting to be sent fails, and what has already left gets a few
   * seconds to be answered. Afterwards the store is not used, and the client can be connected again.
   */
  async close(): Promise<void> {
    await this.#queue.drain()
    await this.#messenger.outbox.settle()
    this.media.close()
    await this.#session.stop()
  }

  /** Unlinks the client from the account, and deletes everything that was stored about it. */
  logout(): Promise<void> {
    return this.#session.logout()
  }

  /**
   * Asks for a code to link the client without a camera: the phone receives a notification where it
   * has to be typed. Another code can be chosen, with 8 letters or digits except 0, I, O and U. It
   * also connects the client.
   */
  async requestPairingCode(phone: string, code?: string): Promise<string> {
    await this.#prepare()
    return this.#session.requestPairingCode(toJid(phone), code)
  }

  /** `chat` is a phone number, or the address of a person, a group or a channel. */
  send(chat: string, content: OutgoingContent, options?: SendOptions): Promise<Message> {
    return this.#messenger.send(chat, content, options)
  }

  /**
   * Sends images and videos together, as an album. The quote and the rest of the options are for all
   * of them. Resolves with one message for each file.
   */
  sendAlbum(chat: string, items: readonly AlbumItem[], options?: SendOptions): Promise<Message[]> {
    return this.#messenger.sendAlbum(chat, items, options)
  }

  /**
   * Gets ready to write to somebody for the first time, or to a group. Whoever knows in advance who
   * is going to get an answer can save them that wait.
   */
  prepare(chat: string): Promise<void> {
    return this.#messenger.prepare(chat)
  }

  /** An empty string removes the reaction. */
  react(target: MessageRef, emoji: string): Promise<void> {
    return this.#messenger.react(target, emoji)
  }

  /** Changes a text or a caption. WhatsApp allows it for about 15 minutes. */
  edit(target: MessageRef, content: OutgoingText | string): Promise<void> {
    return this.#messenger.edit(target, content)
  }

  /** Deletes a message for everyone. */
  delete(target: MessageRef): Promise<void> {
    return this.#messenger.delete(target)
  }

  /** Keeps a message at the top of its chat, for a day unless another time is given. */
  pin(target: MessageRef, seconds?: number): Promise<void> {
    return this.#messenger.pin(target, seconds)
  }

  unpin(target: MessageRef): Promise<void> {
    return this.#messenger.unpin(target)
  }

  /** Chooses options of a poll. An empty list withdraws the vote. */
  vote(poll: MessageRef, options: readonly string[]): Promise<void> {
    return this.#messenger.vote(poll, options)
  }

  /** Says whether this account comes to an event, and with how many people more. */
  answerEvent(event: MessageRef, answer: EventAnswer, extraGuests?: number): Promise<void> {
    return this.#messenger.answerEvent(event, answer, extraGuests)
  }

  markRead(...messages: MessageRef[]): Promise<void> {
    return this.#messenger.markRead(...messages)
  }

  /** Marks voice messages as played. */
  markPlayed(...messages: MessageRef[]): Promise<void> {
    return this.#messenger.markPlayed(...messages)
  }

  /** Asks the server for something that has no method here. Fails if the answer is an error. */
  query(query: Query): Promise<BinaryNode> {
    return this.#session.query(query)
  }

  /**
   * Adds something that runs with each `message` before its listeners, in the order they were
   * added. The ones that arrive in the meantime do not wait.
   */
  use(middleware: Middleware): this {
    this.#middleware = [...this.#middleware, middleware]
    return this
  }

  /** Adds a plugin. If it fails, `connect` rejects. */
  install(plugin: Plugin): this {
    const { name } = plugin
    if (this.#plugins.has(name)) {
      throw new ArgoticError('INVALID_ARGUMENT', `Plugin "${name}" is already installed`)
    }
    const ready = this.#setUp(plugin)
    ready.catch(cause => {
      // Nobody is going to call `connect` any more.
      if (this.#state.status !== 'closed') this.#fail(cause)
    })
    this.#plugins.set(name, ready)
    return this
  }

  // Node.js types the listeners as if they could not be asynchronous. Here they can.
  override on<Name extends EventName>(
    name: Name,
    listener: (...event: ClientEvents[Name]) => unknown
  ): this {
    return super.on(name, listener as never)
  }

  override once<Name extends EventName>(
    name: Name,
    listener: (...event: ClientEvents[Name]) => unknown
  ): this {
    return super.once(name, listener as never)
  }

  /** Whoever logs a client gets which one it is, and never its keys. */
  toJSON(): object {
    return { name: this.name, status: this.#state.status, account: this.account?.jid }
  }

  [inspect.custom](): string {
    return `Client ${inspect(this.toJSON())}`
  }

  async #setUp(plugin: Plugin): Promise<void> {
    try {
      await plugin.setup(this)
    } catch (cause) {
      throw new ArgoticError('PLUGIN_FAILED', `Plugin "${plugin.name}" failed`, { cause })
    }
  }

  async #prepare(): Promise<void> {
    await Promise.all(this.#plugins.values())
    if (this.#state.status !== 'closed') return
    try {
      await this.#features.load()
    } catch (cause) {
      throw new ArgoticError('STORE_FAILED', 'The store could not be read', { cause })
    }
  }

  #follow(state: ConnectionState): void {
    this.#state = state
    if (state.status === 'open') this.#features.greet()
    this.#queue.follow(state)
    this.#announce('connection', state)
  }

  readonly #announce: Emit<ClientEvents> = (name, ...[event]) => {
    this.#trace(name, event)
    if (name === 'message' && this.#middleware.length > 0) this.#filter(event as Message)
    else this.#tell(name, event)
  }

  #filter(message: Message): void {
    const context = { client: this, message, state: {} }
    runMiddleware(this.#middleware, context, () => this.#tell('message', message)).catch(
      (cause: unknown) => this.#fail(cause)
    )
  }

  #tell(name: EventName, event: unknown): void {
    for (const listener of this.rawListeners(name)) void this.#call(listener as Listener, event)
  }

  /** The next part waits until the listeners finish with this one. */
  async #handOver(part: HistoryPart): Promise<void> {
    if (this.#state.status === 'closed') {
      // Not over: what the phone sent is still in the store, and is read again after connecting.
      throw new ArgoticError('CONNECTION_CLOSED', 'The client was closed')
    }
    this.#trace('history', part)
    const listeners = this.rawListeners('history') as Listener[]
    await joinWaits(listeners.map(listener => this.#call(listener, part)))
  }

  /**
   * A failure is always an `error` event. If it could stop the process, a bot with a mistake would
   * take down every other session that lives in it.
   */
  #fail(cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause), { cause })
    this.#trace('error', error)
    const listeners = this.rawListeners('error') as Listener[]
    if (listeners.length === 0) this.#warn(error)
    for (const listener of listeners) {
      void this.#call(listener, error, failure => this.#warn(failure))
    }
  }

  /** Calls a listener. If it is asynchronous, returns a promise that never rejects. */
  #call(
    listener: Listener,
    event: unknown,
    onFailure = (cause: unknown) => this.#fail(cause)
  ): Promise<void> | undefined {
    try {
      const result = listener.call(this, event)
      if (result instanceof Promise) return result.then(() => undefined, onFailure)
    } catch (cause) {
      onFailure(cause)
    }
    return undefined
  }

  #trace(name: EventName, event: unknown): void {
    if (eventTraces.hasSubscribers) eventTraces.publish({ session: this.name, name, event })
  }

  #warn(cause: unknown): void {
    const text = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)
    process.emitWarning(`In session "${this.name}", without a listener for "error": ${text}`, {
      type: 'ArgoticWarning'
    })
  }
}

function describe({ jid, lid, name, platform, businessName }: Account): OwnAccount {
  return {
    jid: toUserJid(jid),
    phone: userOf(jid),
    lid: lid && toUserJid(lid),
    name,
    platform,
    businessName
  }
}
