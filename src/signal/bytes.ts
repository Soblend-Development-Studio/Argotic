import { ArgoticError } from '../errors.ts'

const INITIAL_CAPACITY = 1024
const MAX_RETAINED_CAPACITY = 64 * 1024

/** Reads the compact records kept in the store. Byte ranges are views, not copies. */
export class ByteReader {
  position = 0
  private readonly buffer: Buffer

  constructor(buffer: Buffer) {
    this.buffer = buffer
  }

  uint8(): number {
    return this.buffer[this.advance(1)]
  }

  uint32(): number {
    return this.buffer.readUInt32BE(this.advance(4))
  }

  bytes(length: number): Buffer {
    const start = this.advance(length)
    return this.buffer.subarray(start, start + length)
  }

  /** Bytes preceded by their length. */
  block(): Buffer {
    return this.bytes(this.uint32())
  }

  private advance(length: number): number {
    const start = this.position
    if (start + length > this.buffer.length) {
      throw new ArgoticError('STORE_FAILED', 'A stored record is truncated')
    }
    this.position = start + length
    return start
  }
}

export class ByteWriter {
  private buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
  private position = 0

  reset(): this {
    this.position = 0
    if (this.buffer.length > MAX_RETAINED_CAPACITY) {
      this.buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
    }
    return this
  }

  uint8(value: number): this {
    this.ensure(1)
    this.buffer[this.position++] = value
    return this
  }

  uint32(value: number): this {
    this.ensure(4)
    this.position = this.buffer.writeUInt32BE(value, this.position)
    return this
  }

  bytes(value: Uint8Array): this {
    this.ensure(value.length)
    this.buffer.set(value, this.position)
    this.position += value.length
    return this
  }

  block(value: Uint8Array): this {
    return this.uint32(value.length).bytes(value)
  }

  /** Starts a block whose length is only known when it ends. */
  openBlock(): number {
    this.uint32(0)
    return this.position
  }

  closeBlock(start: number): void {
    this.buffer.writeUInt32BE(this.position - start, start - 4)
  }

  /**
   * Returns a buffer with memory of its own. Records live for long, and a slice of the pool that
   * Node.js uses for small buffers would keep its 8 KB alive.
   */
  finish(): Buffer {
    const output = Buffer.allocUnsafeSlow(this.position)
    this.buffer.copy(output, 0, 0, this.position)
    return output
  }

  private ensure(length: number): void {
    const required = this.position + length
    if (required <= this.buffer.length) return
    const grown = Buffer.allocUnsafeSlow(Math.max(required, this.buffer.length * 2))
    this.buffer.copy(grown, 0, 0, this.position)
    this.buffer = grown
  }
}
