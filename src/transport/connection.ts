import { decodeNode } from '../binary/decoder.ts'
import { encodeNode } from '../binary/encoder.ts'
import type { BinaryNode } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import type { DialOptions } from './dial.ts'
import { FRAME_HEADER_SIZE, FrameReader, writeFrameLength } from './frames.ts'
import {
  CONNECTION_HEADER,
  ClientHandshake,
  ROUTE_MARK,
  WHATSAPP_ROOT_KEY,
  type Ciphers,
  type ClientKeys
} from './handshake.ts'
import { FrameCipher } from './noise.ts'
import { WebSocketClient } from './websocket.ts'

export const WHATSAPP_ORIGIN = 'https://web.whatsapp.com'
export const WHATSAPP_CHAT_URL = 'wss://web.whatsapp.com/ws/chat'

export interface ConnectionOptions extends DialOptions, Omit<ClientKeys, 'rootKey'> {
  url: string
  timeoutMs: number
  /** Only simulated servers need another one. */
  rootKey?: Uint8Array
  /** What the server said last time to reach the data center of the account directly. */
  route?: Buffer
  /** Gives up on connecting. It has no effect on an open connection. */
  signal?: AbortSignal
}

export interface ConnectionHandler {
  onNode(node: BinaryNode): void
  /** Every node that arrived in the same read has been delivered. */
  onDrain(): void
  onClose(error: Error | undefined): void
}

/** An authenticated, encrypted stream of nodes. */
export class Connection {
  private readonly handler: ConnectionHandler
  private readonly frames: FrameReader
  private socket!: WebSocketClient
  private ciphers: Ciphers | undefined
  private knownKey!: Buffer
  private greeting: { handshake: ClientHandshake; ended: PromiseWithResolvers<void> } | undefined
  /** Nodes that arrived before `start`. */
  private early: BinaryNode[] | undefined = []

  private constructor(handler: ConnectionHandler) {
    this.handler = handler
    this.frames = new FrameReader(frame => this.receive(frame))
  }

  /** Resolves when the server has been verified. Nothing is delivered until `start`. */
  static async open(options: ConnectionOptions, handler: ConnectionHandler): Promise<Connection> {
    const connection = new Connection(handler)
    const deadline = new AbortController()
    const timer = setTimeout(() => {
      deadline.abort(
        new ArgoticError('CONNECTION_TIMEOUT', `No connection after ${options.timeoutMs} ms`)
      )
    }, options.timeoutMs)
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal
    try {
      await connection.establish(options, signal)
      return connection
    } catch (error) {
      throw signal.aborted ? signal.reason : error
    } finally {
      clearTimeout(timer)
    }
  }

  get isOpen(): boolean {
    return this.socket.isOpen
  }

  /** What `serverKey` has to be in the next connection. */
  get serverKey(): Buffer {
    return this.knownKey
  }

  /** Delivers what the server sent right after the handshake, and from there on what arrives. */
  start(): void {
    const early = this.early ?? []
    this.early = undefined
    for (const received of early) this.handler.onNode(received)
    if (early.length > 0) this.handler.onDrain()
  }

  send(target: BinaryNode): void {
    if (!this.ciphers) throw new ArgoticError('CONNECTION_CLOSED', 'The connection is not ready')
    const { outgoing } = this.ciphers
    const plaintext = encodeNode(target)
    const length = plaintext.length + FrameCipher.OVERHEAD
    this.socket.send(FRAME_HEADER_SIZE + length, (frame, offset) => {
      writeFrameLength(frame, offset, length)
      outgoing.sealInto(plaintext, frame, offset + FRAME_HEADER_SIZE)
    })
  }

  pause(): void {
    this.socket.pause()
  }

  resume(): void {
    this.socket.resume()
  }

  close(): void {
    this.socket.close()
  }

  destroy(error?: Error): void {
    this.socket.destroy(error)
  }

  private async establish(options: ConnectionOptions, signal: AbortSignal): Promise<void> {
    const { url, proxy, ca, route, rootKey = WHATSAPP_ROOT_KEY } = options
    const address = new URL(url)
    if (route) address.searchParams.set('ED', route.toString('base64url'))
    this.socket = await WebSocketClient.connect(
      address,
      { origin: WHATSAPP_ORIGIN, proxy, ca },
      {
        onData: chunk => this.frames.push(chunk),
        onDrain: () => {
          if (this.ciphers && !this.early) this.handler.onDrain()
        },
        onClose: error => {
          if (this.ciphers) this.handler.onClose(error)
          else this.failHandshake(error)
        }
      },
      signal
    )
    const abort = () => this.socket.destroy(signal.reason as Error)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const handshake = new ClientHandshake({ ...options, rootKey })
      this.sendPlain(handshake.hello(), openingFor(route))
      const ended = Promise.withResolvers<void>()
      this.greeting = { handshake, ended }
      await ended.promise
    } catch (error) {
      this.socket.destroy()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private sendPlain(message: Buffer, header: Buffer = Buffer.alloc(0)): void {
    this.socket.send(header.length + FRAME_HEADER_SIZE + message.length, (frame, offset) => {
      frame.set(header, offset)
      writeFrameLength(frame, offset + header.length, message.length)
      frame.set(message, offset + header.length + FRAME_HEADER_SIZE)
    })
  }

  private receive(frame: Buffer): void {
    if (this.ciphers) {
      const received = decodeNode(this.ciphers.incoming.open(frame))
      if (this.early) this.early.push(received)
      else this.handler.onNode(received)
      return
    }
    if (!this.greeting) throw new ArgoticError('HANDSHAKE_FAILED', 'Unexpected handshake frame')
    const { handshake, ended } = this.greeting
    this.greeting = undefined
    try {
      // At once, because the next frame may come in the same read and needs the keys that this gives.
      const { message, ciphers, serverKey } = handshake.finish(frame)
      if (message) this.sendPlain(message)
      this.knownKey = serverKey
      this.ciphers = ciphers
      ended.resolve()
    } catch (error) {
      ended.reject(error)
    }
  }

  private failHandshake(cause: Error | undefined): void {
    this.greeting?.ended.reject(
      cause instanceof ArgoticError
        ? cause
        : new ArgoticError('CONNECTION_FAILED', 'The connection closed during the handshake', {
            cause
          })
    )
    this.greeting = undefined
  }
}

/** The route goes before everything else, and is not part of the handshake. */
function openingFor(route: Buffer | undefined): Buffer {
  if (!route) return CONNECTION_HEADER
  const prefix = Buffer.alloc(ROUTE_MARK.length + FRAME_HEADER_SIZE)
  prefix.set(ROUTE_MARK)
  writeFrameLength(prefix, ROUTE_MARK.length, route.length)
  return Buffer.concat([prefix, route, CONNECTION_HEADER])
}
