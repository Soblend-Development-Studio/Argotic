import { asBuffer } from '../bytes.ts'
import { ArgoticError } from '../errors.ts'
import type { Int64 } from './types.ts'

export const WireType = {
  Varint: 0,
  Fixed64: 1,
  Bytes: 2,
  Fixed32: 5
} as const

const TWO_32 = 0x1_0000_0000
const INITIAL_CAPACITY = 1024
const MAX_RETAINED_CAPACITY = 64 * 1024

function joinInt64(low: number, high: number, signed: boolean): Int64 {
  const top = signed ? high | 0 : high >>> 0
  if (top >= -0x20_0000 && top < 0x20_0000) return top * TWO_32 + (low >>> 0)
  const joined = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0)
  return signed ? BigInt.asIntN(64, joined) : joined
}

/** Reads protobuf primitives. Byte fields are views over the input, not copies. */
export class ProtoReader {
  readonly buffer: Buffer
  position = 0

  constructor(bytes: Uint8Array) {
    this.buffer = asBuffer(bytes)
  }

  varint32(): number {
    const { buffer } = this
    let byte = buffer[this.position++]
    if (byte < 0x80) return byte
    let value = byte & 0x7f
    for (let shift = 7; shift < 35; shift += 7) {
      byte = buffer[this.position++]
      value |= (byte & 0x7f) << shift
      if (byte < 0x80) return value >>> 0
    }
    // Negative int32 values are sign-extended to ten bytes; the upper ones carry nothing new.
    for (let extra = 0; extra < 5; extra++) {
      if (buffer[this.position++] < 0x80) return value >>> 0
    }
    throw malformed('varint')
  }

  varint64(signed: boolean): Int64 {
    let low = 0
    for (let shift = 0; shift < 28; shift += 7) {
      const byte = this.buffer[this.position++]
      low |= (byte & 0x7f) << shift
      if (byte < 0x80) return low
    }
    let byte = this.buffer[this.position++]
    low |= (byte & 0x0f) << 28
    let high = (byte & 0x7f) >>> 4
    if (byte < 0x80) return joinInt64(low, high, signed)
    for (let shift = 3; shift < 35; shift += 7) {
      byte = this.buffer[this.position++]
      high |= (byte & 0x7f) << shift
      if (byte < 0x80) return joinInt64(low, high, signed)
    }
    throw malformed('varint')
  }

  fixed32(): number {
    const start = this.advance(4)
    return this.buffer.readUInt32LE(start)
  }

  fixed64(signed: boolean): Int64 {
    const start = this.advance(8)
    return joinInt64(this.buffer.readUInt32LE(start), this.buffer.readUInt32LE(start + 4), signed)
  }

  float(): number {
    return this.buffer.readFloatLE(this.advance(4))
  }

  double(): number {
    return this.buffer.readDoubleLE(this.advance(8))
  }

  bytes(): Buffer {
    const length = this.varint32()
    const start = this.advance(length)
    return this.buffer.subarray(start, start + length)
  }

  string(): string {
    const length = this.varint32()
    if (length === 0) return ''
    const start = this.advance(length)
    return this.buffer.toString('utf8', start, start + length)
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WireType.Varint:
        while (this.buffer[this.position++] >= 0x80);
        break
      case WireType.Fixed64:
        this.advance(8)
        break
      case WireType.Bytes:
        this.advance(this.varint32())
        break
      case WireType.Fixed32:
        this.advance(4)
        break
      default:
        throw malformed(`wire type ${wireType}`)
    }
  }

  private advance(length: number): number {
    const start = this.position
    if (start + length > this.buffer.length) throw malformed('length')
    this.position = start + length
    return start
  }
}

/** Appends protobuf primitives to a buffer that is reused between messages. */
export class ProtoWriter {
  private buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
  private position = 0

  reset(): void {
    this.position = 0
    if (this.buffer.length > MAX_RETAINED_CAPACITY) {
      this.buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
    }
  }

  finish(): Buffer {
    const output = Buffer.allocUnsafe(this.position)
    this.buffer.copy(output, 0, 0, this.position)
    return output
  }

  varint32(value: number): void {
    this.ensure(5)
    let rest = value >>> 0
    while (rest >= 0x80) {
      this.buffer[this.position++] = (rest & 0x7f) | 0x80
      rest >>>= 7
    }
    this.buffer[this.position++] = rest
  }

  int32(value: number): void {
    if (value >= 0) this.varint32(value)
    else this.varint64(value)
  }

  varint64(value: Int64): void {
    if (typeof value === 'number' && value >= 0 && value < TWO_32) {
      this.varint32(value)
      return
    }
    this.ensure(10)
    let rest = BigInt.asUintN(64, BigInt(value))
    while (rest >= 0x80n) {
      this.buffer[this.position++] = Number(rest & 0x7fn) | 0x80
      rest >>= 7n
    }
    this.buffer[this.position++] = Number(rest)
  }

  fixed32(value: number): void {
    this.ensure(4)
    this.position = this.buffer.writeUInt32LE(value >>> 0, this.position)
  }

  fixed64(value: Int64): void {
    this.ensure(8)
    this.position = this.buffer.writeBigUInt64LE(
      BigInt.asUintN(64, BigInt(value)),
      this.position
    )
  }

  float(value: number): void {
    this.ensure(4)
    this.position = this.buffer.writeFloatLE(value, this.position)
  }

  double(value: number): void {
    this.ensure(8)
    this.position = this.buffer.writeDoubleLE(value, this.position)
  }

  bytes(value: Uint8Array): void {
    this.varint32(value.length)
    this.ensure(value.length)
    this.buffer.set(value, this.position)
    this.position += value.length
  }

  string(value: string): void {
    const start = this.begin()
    this.ensure(value.length * 3)
    this.position += this.buffer.write(value, this.position, 'utf8')
    this.end(start)
  }

  /** Opens a length-prefixed section, assuming its length will fit in one byte. */
  begin(): number {
    this.ensure(1)
    return ++this.position
  }

  /** Closes a section, moving its content when the length needs more bytes. */
  end(start: number): void {
    const length = this.position - start
    if (length < 0x80) {
      this.buffer[start - 1] = length
      return
    }
    const extra = length < 0x4000 ? 1 : length < 0x20_0000 ? 2 : length < 0x1000_0000 ? 3 : 4
    this.ensure(extra)
    this.buffer.copyWithin(start + extra, start, this.position)
    this.position = start - 1
    this.varint32(length)
    this.position += length
  }

  private ensure(length: number): void {
    const required = this.position + length
    if (required <= this.buffer.length) return
    const grown = Buffer.allocUnsafeSlow(Math.max(required, this.buffer.length * 2))
    this.buffer.copy(grown, 0, 0, this.position)
    this.buffer = grown
  }
}

function malformed(what: string): ArgoticError {
  return new ArgoticError('DECODE_FAILED', `Malformed protobuf: bad ${what}`)
}
