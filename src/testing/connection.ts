import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { decodeNode } from '../binary/decoder.ts'
import { encodeNode } from '../binary/encoder.ts'
import type { BinaryNode } from '../binary/node.ts'
import type { proto } from '../proto/index.ts'
import { FRAME_HEADER_SIZE, FrameReader, writeFrameLength } from '../transport/frames.ts'
import { CONNECTION_HEADER, ROUTE_MARK, type Ciphers } from '../transport/handshake.ts'
import { FrameCipher } from '../transport/noise.ts'
import { ServerHandshake, type Login, type ServerIdentity } from './noise.ts'
import { ServerSocket } from './websocket.ts'

export interface ServerConnectionHandler {
  onLogin(connection: ServerConnection): void
  onNode(connection: ServerConnection, node: BinaryNode): void
  onClose(connection: ServerConnection): void
}

/** One client connected to the simulated server. */
export class ServerConnection {
  /** Both are known once the handshake ends. */
  clientKey: Buffer = Buffer.alloc(0)
  clientPayload: proto.ClientPayload = {}
  /** What the client says to know about the way here. */
  route: Buffer | undefined

  private readonly identity: ServerIdentity
  private readonly handler: ServerConnectionHandler
  private readonly socket: ServerSocket
  private readonly frames = new FrameReader(frame => this.receive(frame))
  private prologue: Buffer | undefined = Buffer.alloc(0)
  private handshake!: ServerHandshake
  private greeted = false
  private ciphers: Ciphers | undefined

  constructor(
    request: IncomingMessage,
    stream: Duplex,
    identity: ServerIdentity,
    handler: ServerConnectionHandler
  ) {
    this.identity = identity
    this.handler = handler
    this.socket = new ServerSocket(request, stream, {
      onData: chunk => this.push(chunk),
      onClose: () => handler.onClose(this)
    })
  }

  send(target: BinaryNode): void {
    if (this.ciphers) this.socket.send(sealNode(this.ciphers.outgoing, target))
  }

  /** Sends several nodes in one WebSocket message, as WhatsApp does under load. */
  sendTogether(targets: readonly BinaryNode[]): void {
    const { ciphers } = this
    if (!ciphers) return
    this.socket.send(Buffer.concat(targets.map(target => sealNode(ciphers.outgoing, target))))
  }

  close(): void {
    this.socket.close()
  }

  destroy(): void {
    this.socket.destroy()
  }

  private push(chunk: Buffer): void {
    if (!this.prologue) {
      this.frames.push(chunk)
      return
    }
    const data = Buffer.concat([this.prologue, chunk])
    this.prologue = data
    let start = 0
    if (data.subarray(0, ROUTE_MARK.length).equals(ROUTE_MARK)) {
      const routeStart = ROUTE_MARK.length + FRAME_HEADER_SIZE
      if (data.length < routeStart) return
      start = routeStart + data.readUIntBE(ROUTE_MARK.length, FRAME_HEADER_SIZE)
      this.route = Buffer.from(data.subarray(routeStart, start))
    }
    const end = start + CONNECTION_HEADER.length
    if (data.length < end) return
    this.prologue = undefined
    this.handshake = new ServerHandshake(this.identity, data.subarray(start, end))
    this.frames.push(data.subarray(end))
  }

  private receive(frame: Buffer): void {
    if (this.ciphers) {
      this.handler.onNode(this, decodeNode(this.ciphers.incoming.open(frame)))
    } else if (!this.greeted) {
      this.greeted = true
      const { response, login } = this.handshake.respond(frame)
      if (login && login.payload.username === undefined) {
        // WhatsApp hangs up too: only linked devices can skip the introduction.
        this.destroy()
        return
      }
      this.sendPlain(response)
      if (login) this.logIn(login)
    } else {
      this.logIn(this.handshake.finish(frame))
    }
  }

  private logIn({ staticKey, payload, ciphers }: Login): void {
    this.clientKey = staticKey
    this.clientPayload = payload
    this.ciphers = ciphers
    this.handler.onLogin(this)
  }

  private sendPlain(message: Buffer): void {
    const frame = Buffer.alloc(FRAME_HEADER_SIZE + message.length)
    writeFrameLength(frame, 0, message.length)
    frame.set(message, FRAME_HEADER_SIZE)
    this.socket.send(frame)
  }
}

function sealNode(cipher: FrameCipher, target: BinaryNode): Buffer {
  const plaintext = encodeNode(target)
  const length = plaintext.length + FrameCipher.OVERHEAD
  const frame = Buffer.allocUnsafe(FRAME_HEADER_SIZE + length)
  writeFrameLength(frame, 0, length)
  cipher.sealInto(plaintext, frame, FRAME_HEADER_SIZE)
  return frame
}
