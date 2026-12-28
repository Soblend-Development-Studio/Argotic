import { setTimeout as sleep } from 'node:timers/promises'
import { toUserJid } from '../binary/jid.ts'
import { findChild, node, type BinaryNode } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import { KeyRing } from '../signal/keyring.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { Journal } from '../store/journal.ts'
import { SessionStore } from '../store/session-store.ts'
import type { Store } from '../store/store.ts'
import { joinWaits } from '../store/waits.ts'
import { queryTraces, stanzaTraces } from '../telemetry/traces.ts'
import { AddressBook } from './addresses.ts'
import {
  createCredentials,
  restoreCredentials,
  serializeCredentials,
  type Account,
  type Credentials
} from './credentials.ts'
import { DeviceDirectory } from './devices.ts'
import type { DeviceDescription, Version } from './login.ts'
import type { Pairing, QrCode } from './pairing.ts'
import {
  FIRST_PREKEYS,
  MIN_PREKEYS,
  MORE_PREKEYS,
  countPreKeys,
  issueBundle,
  uploadPreKeys,
  type PreKeyHost
} from './prekeys.ts'
import type { Query } from './queries.ts'
import { StanzaQueue } from './queue.ts'
import { Stream, type StreamEnd, type StreamHost, type StreamTarget } from './stream.ts'

/**
 * Stanzas that the server delivers again until they are acknowledged. Messages and statuses are
 * too, but how to answer them depends on whether they can be read.
 */
const ACKNOWLEDGED: ReadonlySet<string> = new Set(['call', 'notification', 'receipt'])

export type ConnectionState =
  | { status: 'connecting' }
  | { status: 'open' }
  | { status: 'reconnecting'; attempt: number; delayMs: number; reason: ArgoticError | undefined }
  | { status: 'closed'; reason: ArgoticError | undefined }

export interface ReconnectPolicy {
  /** Failed attempts in a row before giving up. */
  attempts: number
  minDelayMs: number
  maxDelayMs: number
}

export interface SessionOptions {
  name: string
  store: Store
  device: DeviceDescription
  target: StreamTarget
  queryTimeoutMs: number
  reconnect: ReconnectPolicy
  /** Called when the server says that the version of WhatsApp Web is too old. */
  findVersion(): Promise<Version>
}

export interface SessionHandler {
  onConnection(state: ConnectionState): void
  onQr(code: QrCode): void
  onPaired(account: Account): void
  onCaughtUp(): void
  onDirty(type: string): void
  onIdentityChange(address: string): void
  onError(error: ArgoticError): void
}

export interface StanzaHandler {
  /** Whether the stanzas that follow must wait for the promise that `process` returns. */
  readonly ordered?: boolean
  /** Loads what `process` needs. Called again after waiting, until it returns undefined. */
  prepare?(stanzas: readonly BinaryNode[]): Promise<void> | undefined
  /** If it returns a promise, the stanza is acknowledged once it resolves. */
  process(stanza: BinaryNode): void | Promise<void>
}

/** A linked device: its credentials, its keys and the connection that it keeps alive. */
export class Session implements PreKeyHost {
  readonly name: string
  readonly storage: SessionStore
  readonly keyRing: KeyRing
  readonly addresses: AddressBook
  readonly devices: DeviceDirectory
  readonly ask = (query: Query): Promise<BinaryNode> => this.query(query)

  private readonly options: SessionOptions
  private readonly handler: SessionHandler
  private readonly queue: StanzaQueue
  private readonly stanzas = new Map<string, StanzaHandler>()
  private readonly notifications = new Map<string, StanzaHandler>()
  private device: DeviceDescription
  private loaded: Credentials | undefined
  private stream: Stream | undefined
  private stopping: AbortController | undefined
  private opened = deferred<void>()
  private pairing = deferred<Pairing>()
  private finished: Promise<void> = Promise.resolve()
  private clockOffsetMs = 0
  private distrustsRoute = false
  private uploading = false
  /** When each stanza arrived, only while somebody measures it. */
  private readonly arrivals = new WeakMap<BinaryNode, number>()

  constructor(options: SessionOptions, handler: SessionHandler) {
    this.name = options.name
    this.options = options
    this.handler = handler
    this.device = options.device
    this.storage = new SessionStore(options.store, options.name, {
      onError: error => handler.onError(error)
    })
    this.keyRing = new KeyRing(this.storage, {
      identity: () => this.credentials.identity,
      signedPreKey: () => this.credentials.signedPreKey,
      onIdentityChange: address => handler.onIdentityChange(address)
    })
    this.addresses = new AddressBook(this.storage)
    this.devices = new DeviceDirectory(this.storage, this.addresses, this.ask)
    this.queue = new StanzaQueue({
      prepare: stanzas => this.prepare(stanzas),
      process: stanza =>
        stanzaTraces.hasSubscribers ? this.processMeasured(stanza) : this.process(stanza),
      onIdle: () => this.journal.flush(),
      onPressure: high => (high ? this.stream?.pause() : this.stream?.resume()),
      onFailure: cause => {
        // Nothing was acknowledged, so the server delivers it again after reconnecting.
        const error = new ArgoticError('STORE_FAILED', 'The store could not be read', { cause })
        this.stream?.close({ error, retry: 'later' })
      }
    })
    this.onNotification('encrypt', { process: notice => this.receiveKeyNotice(notice) })
    this.onNotification('devices', { process: notice => this.receiveDeviceChange(notice) })
    this.onNotification('link_code_companion_reg', {
      process: notice => this.pairing.promise.then(pairing => pairing.acceptCode(notice))
    })
  }

  get journal(): Journal {
    return this.storage.journal
  }

  get credentials(): Credentials {
    if (!this.loaded) throw new ArgoticError('NOT_PAIRED', `Session "${this.name}" is not loaded`)
    return this.loaded
  }

  /** Throws if the session has not been paired. */
  get account(): Account {
    const account = this.loaded?.account
    if (!account) throw new ArgoticError('NOT_PAIRED', `Session "${this.name}" is not paired`)
    return account
  }

  get isPaired(): boolean {
    return this.loaded?.account !== undefined
  }

  get isOpen(): boolean {
    return this.stream?.isReady === true
  }

  /** Clock of the server. The one of this machine may be wrong. */
  get now(): number {
    return Date.now() + this.clockOffsetMs
  }

  onStanza(tag: string, handler: StanzaHandler): void {
    this.stanzas.set(tag, handler)
  }

  onNotification(type: string, handler: StanzaHandler): void {
    this.notifications.set(type, handler)
  }

  /** Reads the stored credentials, or creates new ones. */
  async load(): Promise<void> {
    if (this.loaded) return
    const stored = await this.storage.read('account', 'self')
    this.loaded ??= stored ? restoreCredentials(stored) : createCredentials()
  }

  /**
   * Connects and stays connected. Resolves when the session is open, however many attempts that
   * takes, and rejects if it ends before.
   */
  start(): Promise<void> {
    if (!this.stopping) {
      this.journal.open()
      this.stopping = new AbortController()
      this.finished = this.run(this.stopping.signal)
    }
    return this.opened.promise
  }

  /** Closes the connection, and leaves the store alone. The session can be started again. */
  async stop(): Promise<void> {
    this.stopping?.abort()
    this.stream?.close({ error: undefined, retry: 'never' })
    await this.finished
  }

  /** Unlinks this device from the account and forgets everything about it. */
  async logout(): Promise<void> {
    const { jid } = this.account
    await this.query({
      xmlns: 'md',
      type: 'set',
      content: [node('remove-companion-device', { jid, reason: 'user_initiated' })]
    })
    const error = new ArgoticError('LOGGED_OUT', 'The device was unlinked with logout()')
    this.stream?.close({ error, retry: 'never' })
    await this.finished
  }

  /** Gets a code to type on the phone, instead of scanning a QR code. */
  async requestPairingCode(jid: string, code?: string): Promise<string> {
    await this.load()
    if (this.isPaired) {
      throw new ArgoticError('PAIRING_FAILED', `Session "${this.name}" is already paired`)
    }
    this.start().catch(() => undefined)
    return (await this.pairing.promise).requestCode(jid, code)
  }

  send(target: BinaryNode): void {
    this.requireStream().send(target)
  }

  /**
   * If the connection was lost, waits until it is back. What only reads is asked again if it is lost
   * before the answer. A change is not, because the server may have made it already.
   */
  query(query: Query): Promise<BinaryNode> {
    const { stream } = this
    const run = () => (stream?.isReady ? this.queryNow(stream, query) : this.queryLater(query))
    if (!queryTraces.hasSubscribers) return run()
    const { type, xmlns } = query
    return queryTraces.tracePromise(run, { session: this.name, type, xmlns })
  }

  /** Answers on the current connection once everything written until now is stored. */
  reply(target: BinaryNode): void {
    const { stream } = this
    this.journal.afterCommit(() => stream?.trySend(target))
  }

  /** Like `reply`, and resolves with the acknowledgement of the server. */
  async deliver(target: BinaryNode): Promise<BinaryNode> {
    const stream = this.requireStream()
    const answer = stream.acknowledged(target.attrs.id!)
    this.journal.afterCommit(() => stream.trySend(target))
    this.journal.flush()
    return answer
  }

  /** Our keys, with a one-time key that nobody else will receive. */
  issueBundle(): PreKeyBundle {
    return issueBundle(this.credentials, this.keyRing)
  }

  /** Tells the server not to deliver a stanza again. */
  acknowledge(stanza: BinaryNode, error?: number): void {
    const { id, from, participant, recipient, type } = stanza.attrs
    this.reply(
      node('ack', {
        class: stanza.tag,
        id,
        to: from,
        participant,
        recipient,
        type: stanza.tag === 'message' ? undefined : type,
        error: error?.toString()
      })
    )
  }

  rename(name: string): void {
    this.account.name = name
    this.saveCredentials()
  }

  saveCredentials(): void {
    this.journal.put('account', 'self', serializeCredentials(this.credentials))
  }

  private async run(signal: AbortSignal): Promise<void> {
    let reason: ArgoticError | undefined
    try {
      await this.load()
      this.handler.onConnection({ status: 'connecting' })
      reason = await this.stayConnected(signal)
    } catch (cause) {
      reason = new ArgoticError('STORE_FAILED', 'The credentials could not be read', { cause })
    }
    if (reason?.code === 'LOGGED_OUT') await this.forget()
    await this.journal.close()
    this.finish(reason)
  }

  /** Returns why the session cannot go on, or undefined if it was asked to stop. */
  private async stayConnected(signal: AbortSignal): Promise<ArgoticError | undefined> {
    const { attempts, minDelayMs, maxDelayMs } = this.options.reconnect
    let failures = 0
    let hurried = false
    let updated = false
    for (;;) {
      const end = await this.connectOnce(signal)
      if (signal.aborted) return undefined
      if (end.wasReady) failures = 0
      if (end.error?.code === 'CLIENT_OUTDATED' && !updated) {
        const version = await this.options.findVersion().catch(() => undefined)
        if (!version) return end.error
        this.device = { ...this.device, version }
        updated = true
        continue
      }
      if (end.retry === 'never') return end.error
      if (end.retry === 'reroute') continue
      if (end.retry === 'now' && !hurried) {
        hurried = true
        continue
      }
      hurried = false
      if (++failures > attempts) return end.error
      // Random waits keep many sessions that lost the connection together from coming back together.
      const ceiling = Math.min(maxDelayMs, minDelayMs * 2 ** failures)
      const delayMs = Math.round(minDelayMs + Math.random() * (ceiling - minDelayMs))
      const { error: reason } = end
      this.handler.onConnection({ status: 'reconnecting', attempt: failures, delayMs, reason })
      await sleep(delayMs, undefined, { signal }).catch(() => undefined)
      if (signal.aborted) return undefined
    }
  }

  private async connectOnce(signal: AbortSignal): Promise<StreamEnd> {
    const route = this.distrustsRoute ? undefined : this.credentials.route
    try {
      this.stream = await Stream.open(this.streamHost(route), signal)
      this.distrustsRoute = false
    } catch (cause) {
      // A route can stop working, but it can also be the network: one attempt with it, one without.
      this.distrustsRoute = route !== undefined
      // In case the server did not like that we already knew its key.
      this.credentials.serverKey = undefined
      const error =
        cause instanceof ArgoticError
          ? cause
          : new ArgoticError('CONNECTION_FAILED', 'The connection could not be opened', { cause })
      return { error, retry: 'later', wasReady: false }
    }
    this.rememberServer(this.stream.serverKey)
    if (signal.aborted) this.stream.close({ error: undefined, retry: 'never' })
    else this.stream.start()
    const end = await this.stream.ended
    this.stream = undefined
    this.queue.clear()
    if (end.wasReady) this.opened = deferred()
    this.pairing = deferred()
    return end
  }

  /** It is stored with the rest of the credentials once the session is paired. */
  private rememberServer(key: Buffer): void {
    if (this.credentials.serverKey?.equals(key)) return
    this.credentials.serverKey = key
    if (this.isPaired) this.saveCredentials()
  }

  private rememberRoute(route: Buffer): void {
    if (this.credentials.route?.equals(route)) return
    this.credentials.route = route
    if (this.isPaired) this.saveCredentials()
  }

  private streamHost(route: Buffer | undefined): StreamHost {
    const { target, queryTimeoutMs } = this.options
    return {
      credentials: this.credentials,
      device: this.device,
      target,
      route,
      needsRoute: this.credentials.route === undefined,
      queryTimeoutMs,
      afterCommit: action => {
        this.journal.afterCommit(action)
        this.journal.flush()
      },
      onPairingOffered: pairing => this.pairing.resolve(pairing),
      onQr: code => this.handler.onQr(code),
      onPaired: account => {
        this.credentials.account = account
        this.saveCredentials()
        this.handler.onPaired(account)
      },
      onLogin: success => this.completeLogin(success),
      onReady: () => {
        this.opened.resolve()
        this.handler.onConnection({ status: 'open' })
      },
      onStanza: stanza => {
        if (stanzaTraces.hasSubscribers) this.arrivals.set(stanza, performance.now())
        this.queue.push(stanza)
      },
      onAnswer: () => this.queue.yield(),
      onDirty: type => {
        if (type === 'account_sync') this.devices.forget(this.account.jid)
        this.handler.onDirty(type)
      },
      onRoute: next => this.rememberRoute(next),
      onCaughtUp: () => this.handler.onCaughtUp(),
      onDrain: () => this.journal.flush()
    }
  }

  private async queryNow(stream: Stream, query: Query): Promise<BinaryNode> {
    try {
      return await stream.query(query)
    } catch (error) {
      const isInterrupted = error instanceof ArgoticError && error.code === 'CONNECTION_CLOSED'
      if (!isInterrupted || (query.type === 'set' && !query.repeatable)) throw error
      return this.queryLater(query)
    }
  }

  private async queryLater(query: Query): Promise<BinaryNode> {
    if (!this.stopping) throw new ArgoticError('CONNECTION_CLOSED', 'The session is not connected')
    const { timeoutMs = this.options.queryTimeoutMs } = query
    const { promise: expired, reject } = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      reject(new ArgoticError('CONNECTION_CLOSED', `There was no connection in ${timeoutMs} ms`))
    }, timeoutMs)
    try {
      await Promise.race([this.opened.promise, expired])
    } finally {
      clearTimeout(timer)
    }
    return this.requireStream().query(query)
  }

  private async completeLogin({ attrs }: BinaryNode): Promise<void> {
    const { account } = this
    if (attrs.t) this.clockOffsetMs = Number(attrs.t) * 1000 - Date.now()
    if (attrs.lid && attrs.lid !== account.lid) {
      account.lid = attrs.lid
      this.saveCredentials()
    }
    const own = [account.jid, account.lid].filter(jid => jid !== undefined).map(toUserJid)
    await this.addresses.load(own)
    this.addresses.learn(own[0], own[1])
    if (this.credentials.nextPreKeyId === 1) {
      await uploadPreKeys(this, FIRST_PREKEYS, query => this.requireStream().query(query))
    } else {
      this.refillPreKeys(countPreKeys(this.ask))
    }
    this.journal.flush()
  }

  /** Our one-time keys run low, or a contact installed WhatsApp again. */
  private async receiveKeyNotice(notice: BinaryNode): Promise<void> {
    const left = findChild(notice, 'count')?.attrs.value
    if (left !== undefined) {
      this.refillPreKeys(Promise.resolve(Number(left)))
      return
    }
    const user = notice.attrs.from!
    if (!findChild(notice, 'identity')) return
    await this.addresses.load([user])
    // Linked devices are unlinked when that happens, so only the session with the phone matters.
    const phone = this.addresses.lidOf(user) ?? user
    this.keyRing.sessions.delete(phone)
    this.devices.forget(user)
    this.handler.onIdentityChange(phone)
  }

  private async receiveDeviceChange({ attrs }: BinaryNode): Promise<void> {
    const user = attrs.from!
    await this.addresses.load([user])
    this.addresses.learn(user, attrs.lid)
    this.devices.forget(user)
  }

  private refillPreKeys(left: Promise<number>): void {
    left
      .then(async count => {
        if (count >= MIN_PREKEYS || this.uploading) return
        this.uploading = true
        await uploadPreKeys(this, MORE_PREKEYS).finally(() => (this.uploading = false))
      })
      .catch((error: ArgoticError) => {
        // The count is checked again on the next login.
        if (error.code !== 'CONNECTION_CLOSED') this.handler.onError(error)
      })
  }

  private handlerOf({ tag, attrs }: BinaryNode): StanzaHandler | undefined {
    return tag === 'notification' ? this.notifications.get(attrs.type ?? '') : this.stanzas.get(tag)
  }

  private prepare(stanzas: readonly BinaryNode[]): Promise<void> | undefined {
    if (stanzas.length === 1) return this.handlerOf(stanzas[0])?.prepare?.(stanzas)
    const waits: (Promise<void> | undefined)[] = []
    for (const [handler, own] of Map.groupBy(stanzas, stanza => this.handlerOf(stanza))) {
      waits.push(handler?.prepare?.(own))
    }
    return joinWaits(waits)
  }

  /** Returns a promise only if the stanzas that follow must wait for it. */
  private process(stanza: BinaryNode): Promise<void> | undefined {
    const acknowledged = ACKNOWLEDGED.has(stanza.tag)
    const handler = this.handlerOf(stanza)
    try {
      const result = handler?.process(stanza)
      if (result) {
        const finished = result
          .catch((error: unknown) => this.report(stanza, error))
          .finally(() => {
            if (acknowledged) this.acknowledge(stanza)
            this.journal.flush()
          })
        return handler?.ordered ? finished : undefined
      }
    } catch (error) {
      this.report(stanza, error)
    }
    if (acknowledged) this.acknowledge(stanza)
    return undefined
  }

  private processMeasured(stanza: BinaryNode): Promise<void> | undefined {
    const finish = () => {
      const arrivedAt = this.arrivals.get(stanza)
      if (arrivedAt === undefined) return
      const durationMs = performance.now() - arrivedAt
      stanzaTraces.publish({ session: this.name, tag: stanza.tag, durationMs })
    }
    const finished = this.process(stanza)
    if (finished) return finished.then(finish)
    finish()
    return undefined
  }

  /** What fails once would fail every time, so the stanza is acknowledged anyway. */
  private report(stanza: BinaryNode, cause: unknown): void {
    this.handler.onError(
      cause instanceof ArgoticError
        ? cause
        : new ArgoticError('DECODE_FAILED', `Could not process a <${stanza.tag}>`, { cause })
    )
  }

  private requireStream(): Stream {
    if (!this.stream) throw new ArgoticError('CONNECTION_CLOSED', 'The session is not connected')
    return this.stream
  }

  private async forget(): Promise<void> {
    this.loaded = undefined
    try {
      await this.storage.clear()
    } catch (cause) {
      this.handler.onError(
        new ArgoticError('STORE_FAILED', 'The session could not be deleted', { cause })
      )
    }
  }

  private finish(reason: ArgoticError | undefined): void {
    const error = reason ?? new ArgoticError('CONNECTION_CLOSED', 'The session was stopped')
    this.stopping = undefined
    this.opened.reject(error)
    this.opened = deferred()
    this.pairing.reject(error)
    this.pairing = deferred()
    this.handler.onConnection({ status: 'closed', reason })
  }
}

/** A promise to settle later, whose rejection may have nobody interested in it. */
function deferred<T>(): PromiseWithResolvers<T> {
  const result = Promise.withResolvers<T>()
  result.promise.catch(() => undefined)
  return result
}
