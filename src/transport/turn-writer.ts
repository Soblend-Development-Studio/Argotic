import type { Writable } from 'node:stream'

/** Holding back more than this would only delay it. */
const MAX_GATHERED_BYTES = 64 * 1024

/**
 * Joins what is written in one turn of the event loop, like the receipt of a message and its answer,
 * into a single system call. Each call costs more than encrypting a message.
 */
export class TurnWriter {
  private readonly stream: Writable
  private gathering = false

  constructor(stream: Writable) {
    this.stream = stream
  }

  write(chunk: Uint8Array): void {
    if (!this.gathering) this.gather()
    this.stream.write(chunk)
    if (this.stream.writableLength > MAX_GATHERED_BYTES) this.release()
  }

  private gather(): void {
    this.gathering = true
    this.stream.cork()
    // A tick runs before the promises of its turn, unless it is one of them who asks for it.
    queueMicrotask(() => process.nextTick(this.release))
  }

  private readonly release = (): void => {
    if (!this.gathering) return
    this.gathering = false
    this.stream.uncork()
  }
}
