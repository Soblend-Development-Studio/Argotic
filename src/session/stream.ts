import { SERVER_JID } from '../binary/jid.ts'
import { findChild, node, type BinaryNode } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import { Connection, type ConnectionOptions } from '../transport/connection.ts'
import { OfflineCatchUp } from './catch-up.ts'
import type { Account, Credentials } from './credentials.ts'
import { loginPayload, registrationPayload, type DeviceDescription } from './login.ts'
import { Pairing, type QrCode } from './pairing.ts'
import { Queries, type Query } from './queries.ts'
import { judgeFailure, judgeStreamError, type Verdict } from './verdict.ts'

const PING_MIN_MS = 20_000
const PING_MAX_MS = 30_000
/** The route comes right after the login. Without it everything works, only slower. */
const ROUTE_WAIT_MS = 1000

const PING = { xmlns: 'w:p', type: 'get', to: SERVER_JID } as const

export type StreamTarget = Omit<
  ConnectionOptions,
  'clientPayload' | 'route' | 'signal' | 'staticKey'
>

export interface StreamHost {
  readonly credentials: Credentials
  readonly device: DeviceDescription
  readonly target: StreamTarget
  readonly route: Buffer | undefined
  /** No connection has learned the route yet. */
  readonly needsRoute: boolean
  readonly queryTimeoutMs: number
  afterCommit(action: () => void): void
  onQr(code: QrCode): void
  onPaired(account: Account): void
  /** The server will only link this device if somebody scans a code or types it. */
  onPairingOffered(pairing: Pairing): void
  /** The server accepted the login. The stream is not ready for messages until it resolves. */
  onLogin(success: BinaryNode): Promise<void>
  onReady(): void
  onStanza(stanza: BinaryNode): void
  /** Somebody received the answer that they were waiting for. */
  onAnswer(): void
  onDirty(type: string): void
  /** The next connection can go straight to the data center of the account. */
  onRoute(route: Buffer): void
  /** Everything that arrived while the device was away has been delivered. */
  onCaughtUp(): void
  onDrain(): void
}

export interface StreamEnd extends Verdict {
  wasReady: boolean
}

/** One connection to the server, from the login until it closes. */
export class Stream {
  /** Resolves with the verdict when the connection closes. */
  readonly ended: Promise<StreamEnd>

  private readonly host: StreamHost
  private readonly queries: Queries
  private readonly pairing: Pairing
  private readonly catchUp = new OfflineCatchUp(size => this.requestOffline(size))
  private readonly end = Promise.withResolvers<StreamEnd>()
  private readonly routed = Promise.withResolvers<true>()
  private connection!: Connection
  private verdict: Verdict | undefined
  private pingTimer: NodeJS.Timeout | undefined
  private heard = true
  private paused = false
  private ready = false

  private constructor(host: StreamHost) {
    this.host = host
    this.ended = this.end.promise
    this.queries = new Queries(host.queryTimeoutMs)
    this.pairing = new Pairing({
      credentials: host.credentials,
      device: host.device,
      send: target => host.afterCommit(() => this.trySend(target)),
      query: query => this.query(query),
      onQr: code => host.onQr(code),
      onPaired: account => host.onPaired(account),
      onFailed: error => host.afterCommit(() => this.close({ error, retry: 'never' }))
    })
  }

  static async open(host: StreamHost, signal: AbortSignal): Promise<Stream> {
    const stream = new Stream(host)
    const { credentials, device, target } = host
    const { account, noiseKey, serverKey } = credentials
    const introduction = account
      ? { clientPayload: loginPayload(account, device), serverKey }
      : // WhatsApp hangs up on a device that is not linked yet if it uses the key of the server.
        { clientPayload: registrationPayload(credentials, device) }
    stream.connection = await Connection.open(
      { ...target, ...introduction, route: host.route, signal, staticKey: noiseKey },
      {
        onNode: stanza => stream.receive(stanza),
        onDrain: () => host.onDrain(),
        onClose: error => stream.finish(error)
      }
    )
    stream.schedulePing()
    return stream
  }

  get serverKey(): Buffer {
    return this.connection.serverKey
  }

  /** Begins to attend to what the server sends. */
  start(): void {
    this.connection.start()
  }

  /** Whether messages can be sent. */
  get isReady(): boolean {
    return this.ready && this.connection.isOpen
  }

  send(target: BinaryNode): void {
    this.connection.send(target)
  }

  /** For answers that lose their meaning if the connection closes, like an acknowledgement. */
  trySend(target: BinaryNode): void {
    if (this.connection.isOpen) this.connection.send(target)
  }

  query(query: Query): Promise<BinaryNode> {
    return this.queries.request(query, target => this.connection.send(target))
  }

  /** Waits for the server to acknowledge the stanza with this id. */
  acknowledged(id: string): Promise<BinaryNode> {
    return this.queries.expect(id)
  }

  pause(): void {
    this.paused = true
    this.connection.pause()
  }

  resume(): void {
    this.paused = false
    this.connection.resume()
  }

  close(verdict: Verdict): void {
    this.verdict ??= verdict
    this.connection.close()
  }

  private receive(stanza: BinaryNode): void {
    this.heard = true
    switch (stanza.tag) {
      case 'iq':
        this.receiveIq(stanza)
        break
      case 'ack':
        this.receiveAnswer(stanza)
        break
      case 'success':
        void this.logIn(stanza)
        break
      case 'failure':
        this.close(judgeFailure(stanza))
        break
      case 'stream:error':
        this.close(judgeStreamError(stanza))
        break
      case 'ib':
        this.receiveBulletin(stanza)
        break
      default:
        this.catchUp.note(stanza)
        this.host.onStanza(stanza)
    }
  }

  private receiveAnswer(stanza: BinaryNode): void {
    if (this.queries.answer(stanza)) this.host.onAnswer()
  }

  private receiveIq(stanza: BinaryNode): void {
    const { type, id, xmlns } = stanza.attrs
    if (type === 'result' || type === 'error') {
      this.receiveAnswer(stanza)
    } else if (findChild(stanza, 'pair-device')) {
      this.pairing.offer(stanza)
      this.host.onPairingOffered(this.pairing)
    } else if (findChild(stanza, 'pair-success')) {
      this.pairing.complete(stanza)
    } else if (xmlns === 'urn:xmpp:ping') {
      this.trySend(node('iq', { type: 'result', to: SERVER_JID, id }))
    }
  }

  private receiveBulletin(stanza: BinaryNode): void {
    const dirty = findChild(stanza, 'dirty')
    const route = findChild(findChild(stanza, 'edge_routing'), 'routing_info')?.content
    if (route instanceof Uint8Array && route.length > 0) {
      this.host.onRoute(Buffer.from(route))
      this.routed.resolve(true)
    }
    if (findChild(stanza, 'offline_preview')) this.catchUp.start()
    if (findChild(stanza, 'offline')) {
      this.catchUp.stop()
      this.host.onCaughtUp()
    }
    if (dirty) {
      const { type = '', timestamp } = dirty.attrs
      this.host.onDirty(type)
      this.query({
        xmlns: 'urn:xmpp:whatsapp:dirty',
        type: 'set',
        content: [node('clean', { type, timestamp })]
        // The server marks it again on the next login if this is lost.
      }).catch(() => undefined)
    }
  }

  private async logIn(success: BinaryNode): Promise<void> {
    try {
      await this.host.onLogin(success)
      if (this.host.needsRoute && (await this.learnsRoute())) {
        this.close({ error: undefined, retry: 'reroute' })
        return
      }
      const activated = this.query({ xmlns: 'passive', type: 'set', content: [node('active')] })
      this.ready = true
      // Before the answer, because messages may come right behind it in the same read.
      this.host.onReady()
      await activated
    } catch (cause) {
      const error = new ArgoticError('CONNECTION_FAILED', 'The login could not be completed', {
        cause
      })
      this.close({ error, retry: 'later' })
    }
  }

  /** Before the client says that it is active, so that nothing is interrupted. */
  private async learnsRoute(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<false>(resolve => {
      timer = setTimeout(resolve, ROUTE_WAIT_MS, false)
    })
    const learned = await Promise.race([this.routed.promise, this.ended.then(() => false), expired])
    clearTimeout(timer)
    return learned
  }

  private requestOffline(size: number): void {
    this.trySend(node('ib', {}, [node('offline_batch', { count: String(size) })]))
  }

  /** Any traffic proves that the connection works, so a ping only needs something to come back. */
  private schedulePing(): void {
    const wait = PING_MIN_MS + Math.random() * (PING_MAX_MS - PING_MIN_MS)
    this.pingTimer = setTimeout(() => {
      if (!this.heard && !this.paused) {
        this.verdict = {
          error: new ArgoticError('CONNECTION_TIMEOUT', 'The server stopped answering'),
          retry: 'later'
        }
        this.connection.destroy()
        return
      }
      this.heard = false
      this.trySend(node('iq', { ...PING, id: this.queries.nextId() }))
      this.schedulePing()
    }, wait)
  }

  private finish(cause: Error | undefined): void {
    clearTimeout(this.pingTimer)
    this.catchUp.stop()
    this.pairing.stop()
    const verdict: Verdict = this.verdict ?? {
      error:
        cause instanceof ArgoticError
          ? cause
          : new ArgoticError('CONNECTION_CLOSED', 'The connection was lost', { cause }),
      retry: 'later'
    }
    this.verdict = verdict
    // The session is the first to know, so that whoever asks again waits for the next connection.
    this.end.resolve({ ...verdict, wasReady: this.ready })
    this.queries.rejectAll(
      new ArgoticError('CONNECTION_CLOSED', 'The connection closed before the answer', {
        cause: verdict.error
      })
    )
  }
}
