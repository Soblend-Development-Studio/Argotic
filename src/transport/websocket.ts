import { createHash } from 'node:crypto'
import type { Socket } from 'node:net'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import { dial, type DialOptions } from './dial.ts'
import { TurnWriter } from './turn-writer.ts'

export interface WebSocketHandler {
  /**
   * Payload bytes in order. Message boundaries are not reported because the WhatsApp framing does
   * not follow them. `chunk` may point into a buffer that is overwritten after the call.
   */
  onData(chunk: Buffer): void
  /** Everything read from the socket in this turn has been delivered. */
  onDrain(): void
  /** The connection is over. Called once. */
  onClose(error: Error | undefined): void
}

export interface WebSocketOptions extends DialOptions {
  origin?: string
}

const Opcode = {
  Continuation: 0,
  Text: 1,
  Binary: 2,
  Close: 8,
  Ping: 9,
  Pong: 10
} as const

const NO_BYTES = Buffer.alloc(0)
const ACCEPT_SUFFIX = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_RESPONSE_HEADERS = 16 * 1024
const CLOSE_GRACE_MS = 2000
const TCP_KEEPALIVE_MS = 30_000
const MASK_SIZE = 4

/**
 * Sockets hand over what they read synchronously and frames are decrypted into buffers of their own
 * during that call, so one read buffer serves every connection of the process.
 */
const sharedReadBuffer = Buffer.allocUnsafeSlow(64 * 1024)

/** Minimal RFC 6455 client: binary messages, no extensions. */
export class WebSocketClient {
  private readonly handler: WebSocketHandler
  private socket!: Socket
  private writer!: TurnWriter
  private closing = false

  private readonly header = Buffer.alloc(10)
  private headerLength = 0
  private opcode = 0
  private payloadLeft = 0
  private control: Buffer[] = []

  private constructor(handler: WebSocketHandler) {
    this.handler = handler
  }

  static async connect(
    url: URL,
    options: WebSocketOptions,
    handler: WebSocketHandler,
    signal: AbortSignal
  ): Promise<WebSocketClient> {
    const client = new WebSocketClient(handler)
    const secure = url.protocol === 'wss:'
    const upgrade = new UpgradeResponse(randomBytes(16).toString('base64'))
    const receive = (chunk: Buffer) => {
      const rest = upgrade.done ? chunk : upgrade.push(chunk)
      if (rest !== undefined) client.receive(rest)
    }
    const socket = await dial(
      {
        host: url.hostname,
        port: Number(url.port || (secure ? 443 : 80)),
        secure,
        onread: {
          buffer: sharedReadBuffer,
          callback: length => {
            receive(sharedReadBuffer.subarray(0, length))
            return true
          }
        }
      },
      options,
      signal
    )
    client.attach(socket, receive)
    socket.write(upgrade.request(url, options.origin))
    const abort = () => socket.destroy(signal.reason as Error)
    signal.addEventListener('abort', abort, { once: true })
    try {
      await upgrade.completed(socket)
    } catch (cause) {
      socket.destroy()
      throw cause instanceof ArgoticError
        ? cause
        : new ArgoticError('CONNECTION_FAILED', 'The connection closed before the upgrade', {
            cause
          })
    } finally {
      signal.removeEventListener('abort', abort)
    }
    return client
  }

  get isOpen(): boolean {
    return this.socket.writable
  }

  /** Sends a message whose payload is written by the caller straight into the outgoing frame. */
  send(length: number, write: (frame: Buffer, offset: number) => void): void {
    if (!this.isOpen) {
      throw new ArgoticError('CONNECTION_CLOSED', 'The connection is closed')
    }
    this.sendFrame(Opcode.Binary, length, write)
  }

  pause(): void {
    this.socket.pause()
  }

  resume(): void {
    this.socket.resume()
  }

  close(): void {
    if (this.closing || !this.socket.writable) return
    this.closing = true
    this.sendFrame(Opcode.Close, 2, (frame, offset) => frame.writeUInt16BE(1000, offset))
    this.socket.end()
    setTimeout(() => this.socket.destroy(), CLOSE_GRACE_MS).unref()
  }

  destroy(error?: Error): void {
    this.socket.destroy(error)
  }

  private attach(socket: Socket, receive: (chunk: Buffer) => void): void {
    this.socket = socket
    this.writer = new TurnWriter(socket)
    socket.setNoDelay(true)
    socket.setKeepAlive(true, TCP_KEEPALIVE_MS)
    // Only emitted by plain sockets that came from a proxy, which were opened without "onread".
    socket.on('data', receive)
    socket.resume()
    let failure: Error | undefined
    socket.on('error', error => (failure = error))
    socket.on('close', () => this.handler.onClose(failure))
  }

  private receive(chunk: Buffer): void {
    try {
      let offset = 0
      while (offset < chunk.length) {
        if (this.payloadLeft === 0) {
          offset = this.readHeader(chunk, offset)
          continue
        }
        const end = Math.min(chunk.length, offset + this.payloadLeft)
        this.payloadLeft -= end - offset
        this.readPayload(chunk.subarray(offset, end))
        offset = end
      }
      this.handler.onDrain()
    } catch (error) {
      this.socket.destroy(error as Error)
    }
  }

  private readHeader(chunk: Buffer, start: number): number {
    let offset = start
    while (offset < chunk.length) {
      this.header[this.headerLength++] = chunk[offset++]
      if (this.headerLength < 2) continue
      const size = this.header[1] & 0x7f
      const headerSize = size === 126 ? 4 : size === 127 ? 10 : 2
      if (this.headerLength < headerSize) continue
      this.headerLength = 0
      if (this.header[0] & 0x70 || this.header[1] & 0x80) {
        throw new ArgoticError('CONNECTION_FAILED', 'Invalid WebSocket frame')
      }
      this.opcode = this.header[0] & 0x0f
      this.payloadLeft =
        size === 126
          ? this.header.readUInt16BE(2)
          : size === 127
            ? Number(this.header.readBigUInt64BE(2))
            : size
      if (this.payloadLeft === 0) this.readPayload(chunk.subarray(offset, offset))
      break
    }
    return offset
  }

  private readPayload(piece: Buffer): void {
    if (this.opcode < Opcode.Close) {
      if (piece.length > 0) this.handler.onData(piece)
      return
    }
    this.control.push(Buffer.from(piece))
    if (this.payloadLeft > 0) return
    const payload = Buffer.concat(this.control)
    this.control = []
    if (this.opcode === Opcode.Ping && this.socket.writable) {
      this.sendFrame(Opcode.Pong, payload.length, (frame, offset) => frame.set(payload, offset))
    } else if (this.opcode === Opcode.Close) {
      this.close()
    }
  }

  private sendFrame(
    opcode: number,
    length: number,
    write: (frame: Buffer, offset: number) => void
  ): void {
    const headerSize = length < 126 ? 2 : length < 0x1_0000 ? 4 : 10
    const start = headerSize + MASK_SIZE
    const frame = Buffer.allocUnsafe(start + length)
    frame[0] = 0x80 | opcode
    if (headerSize === 2) {
      frame[1] = 0x80 | length
    } else if (headerSize === 4) {
      frame[1] = 0x80 | 126
      frame.writeUInt16BE(length, 2)
    } else {
      frame[1] = 0x80 | 127
      frame.writeBigUInt64BE(BigInt(length), 2)
    }
    write(frame, start)
    const mask = randomBytes(MASK_SIZE)
    frame.set(mask, headerSize)
    for (let index = 0; index < length; index++) frame[start + index] ^= mask[index & 3]
    this.writer.write(frame)
  }
}

/** Collects the HTTP response to the upgrade request. */
class UpgradeResponse {
  done = false
  private readonly key: string
  private received: Buffer = NO_BYTES
  private settle: ((error?: Error) => void) | undefined
  private outcome: { error?: Error } | undefined

  constructor(key: string) {
    this.key = key
  }

  request(url: URL, origin: string | undefined): string {
    return [
      `GET ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${this.key}`,
      ...(origin ? [`Origin: ${origin}`] : []),
      '\r\n'
    ].join('\r\n')
  }

  /** Returns the bytes after the headers once they are complete. */
  push(chunk: Buffer): Buffer | undefined {
    this.received = Buffer.concat([this.received, chunk])
    const end = this.received.indexOf('\r\n\r\n')
    if (end === -1) {
      if (this.received.length > MAX_RESPONSE_HEADERS) this.finish(new Error('Headers too long'))
      return undefined
    }
    this.done = true
    this.finish(this.validate(this.received.toString('latin1', 0, end)))
    const rest = this.received.subarray(end + 4)
    this.received = NO_BYTES
    return rest.length > 0 ? rest : undefined
  }

  completed(socket: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
      const onClose = () => this.finish(new Error('Connection closed'))
      this.settle = error => {
        socket.off('close', onClose)
        if (error) reject(error)
        else resolve()
      }
      socket.once('close', onClose)
      if (this.outcome) this.settle(this.outcome.error)
    })
  }

  private finish(error?: Error): void {
    this.outcome ??= { error }
    this.settle?.(this.outcome.error)
  }

  private validate(head: string): Error | undefined {
    const [statusLine, ...lines] = head.split('\r\n')
    const status = /^HTTP\/1\.1 (\d{3})/.exec(statusLine)?.[1]
    if (status !== '101') {
      return new ArgoticError('CONNECTION_FAILED', `The server answered "${statusLine}"`)
    }
    const accept = lines
      .find(line => line.toLowerCase().startsWith('sec-websocket-accept:'))
      ?.slice('sec-websocket-accept:'.length)
      .trim()
    const expected = createHash('sha1')
      .update(this.key + ACCEPT_SUFFIX)
      .digest('base64')
    return accept === expected
      ? undefined
      : new ArgoticError('CONNECTION_FAILED', 'The server sent an invalid WebSocket accept key')
  }
}
