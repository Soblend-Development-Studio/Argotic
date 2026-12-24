import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { TurnWriter } from '../transport/turn-writer.ts'

export interface ServerSocketHandler {
  onData(chunk: Buffer): void
  onClose(): void
}

const ACCEPT_SUFFIX = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OPCODE_BINARY = 2
const OPCODE_CLOSE = 8
const OPCODE_PING = 9
const OPCODE_PONG = 10

/** Server end of a WebSocket, for the binary messages that WhatsApp clients send. */
export class ServerSocket {
  private readonly stream: Duplex
  private readonly writer: TurnWriter
  private readonly handler: ServerSocketHandler
  private pending: Buffer = Buffer.alloc(0)

  constructor(request: IncomingMessage, stream: Duplex, handler: ServerSocketHandler) {
    this.stream = stream
    this.writer = new TurnWriter(stream)
    this.handler = handler
    const accept = createHash('sha1')
      .update(String(request.headers['sec-websocket-key']) + ACCEPT_SUFFIX)
      .digest('base64')
    stream.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    stream.on('data', (chunk: Buffer) => this.receive(chunk))
    // The HTTP server leaves its side open when the client closes.
    stream.on('end', () => stream.end())
    stream.on('error', () => stream.destroy())
    stream.on('close', () => handler.onClose())
  }

  send(payload: Uint8Array): void {
    this.write(OPCODE_BINARY, payload)
  }

  ping(payload: Uint8Array): void {
    this.write(OPCODE_PING, payload)
  }

  close(): void {
    this.write(OPCODE_CLOSE, Buffer.from([0x03, 0xe8]))
    this.stream.end()
  }

  /** Drops the connection without a goodbye, as a network failure would. */
  destroy(): void {
    this.stream.destroy()
  }

  private receive(chunk: Buffer): void {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
    for (;;) {
      const frame = readFrame(this.pending)
      if (!frame) return
      this.pending = this.pending.subarray(frame.size)
      if (frame.opcode === OPCODE_PING) this.write(OPCODE_PONG, frame.payload)
      else if (frame.opcode === OPCODE_CLOSE) this.close()
      else if (frame.opcode < OPCODE_CLOSE) this.handler.onData(frame.payload)
    }
  }

  private write(opcode: number, payload: Uint8Array): void {
    if (!this.stream.writable) return
    const { length } = payload
    let header: Buffer
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length])
    } else if (length < 0x1_0000) {
      header = Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeUInt32BE(length, 6)
    }
    this.writer.write(Buffer.concat([header, payload]))
  }
}

function readFrame(data: Buffer): { opcode: number; payload: Buffer; size: number } | undefined {
  if (data.length < 2) return undefined
  const short = data[1] & 0x7f
  const maskStart = short === 126 ? 4 : short === 127 ? 10 : 2
  if (data.length < maskStart + 4) return undefined
  const length =
    short === 126 ? data.readUInt16BE(2) : short === 127 ? Number(data.readBigUInt64BE(2)) : short
  const start = maskStart + 4
  if (data.length < start + length) return undefined
  const payload = Buffer.allocUnsafe(length)
  for (let index = 0; index < length; index++) {
    payload[index] = data[start + index] ^ data[maskStart + (index & 3)]
  }
  return { opcode: data[0] & 0x0f, payload, size: start + length }
}
