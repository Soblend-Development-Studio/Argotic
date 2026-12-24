import { subscribe } from 'node:diagnostics_channel'
import type { Socket } from 'node:net'

/** Every stanza with a message inside is longer than this, and the rest of them are shorter. */
const SHORTEST_MESSAGE = 200

type Method = (this: unknown, ...args: unknown[]) => unknown

interface Handle {
  onread: Method
  writeBuffer: Method
  writev: Method
}

/**
 * Knows when this process reads from its sockets and when it writes to them. It looks between
 * Node.js and the operating system, so it is the same place for every library, whichever WebSocket
 * client it uses.
 */
export class SocketClock {
  /** When something arrived for the last time. */
  readAt = 0
  private onMessageWritten: ((at: number) => void) | undefined

  constructor() {
    subscribe('net.client.socket', message => {
      const { socket } = message as { socket: Socket }
      socket.once('connect', () => this.watch(socket))
    })
  }

  /** Resolves with the moment when the next message is written. */
  nextMessage(): Promise<number> {
    return new Promise(resolve => (this.onMessageWritten = resolve))
  }

  private watch(socket: Socket): void {
    const { _handle: handle } = socket as unknown as { _handle: Handle }
    const { onread, writeBuffer, writev } = handle
    handle.onread = (...args) => {
      this.readAt = performance.now()
      return onread.apply(handle, args)
    }
    handle.writeBuffer = (...args) => {
      this.note((args[1] as Buffer).length)
      return writeBuffer.apply(handle, args)
    }
    handle.writev = (...args) => {
      const chunks = args[1] as (Buffer | string)[]
      this.note(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
      return writev.apply(handle, args)
    }
  }

  private note(size: number): void {
    if (size < SHORTEST_MESSAGE) return
    this.onMessageWritten?.(performance.now())
    this.onMessageWritten = undefined
  }
}
