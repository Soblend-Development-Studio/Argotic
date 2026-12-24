import { inflateSync } from 'node:zlib'
import { ArgoticError } from '../errors.ts'
import { plainObject } from '../plain-object.ts'
import { COMPRESSED_FLAG, Domain, MAX_PACKED_LENGTH, Tag } from './format.ts'
import { Server, formatJid } from './jid.ts'
import type { Attributes, BinaryNode, NodeContent } from './node.ts'
import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS } from './tokens.ts'

const MAX_INFLATED_SIZE = 64 * 1024 * 1024
const NIBBLE_CHARS = Buffer.from('0123456789-.\0\0\0\0', 'latin1')
const HEX_CHARS = Buffer.from('0123456789ABCDEF', 'latin1')
const unpacked = Buffer.allocUnsafeSlow(MAX_PACKED_LENGTH * 2)
const DecodedAttributes = plainObject<Attributes>()

/** Decodes a decrypted frame. Binary contents are views over `frame`. */
export function decodeNode(frame: Buffer): BinaryNode {
  if (frame.length < 2) throw malformed('empty frame')
  const compressed = (frame[0] & COMPRESSED_FLAG) !== 0
  const reader = compressed
    ? new NodeReader(inflateSync(frame.subarray(1), { maxOutputLength: MAX_INFLATED_SIZE }), 0)
    : new NodeReader(frame, 1)
  return reader.readNode()
}

class NodeReader {
  private readonly buffer: Buffer
  private position: number

  constructor(buffer: Buffer, position: number) {
    this.buffer = buffer
    this.position = position
  }

  readNode(): BinaryNode {
    const size = this.readListSize(this.readByte())
    if (size === 0) throw malformed('empty node')
    const tag = this.readString(this.readByte())
    if (tag === '') throw malformed('node without a tag')
    const attrs = new DecodedAttributes()
    for (let remaining = (size - 1) >> 1; remaining > 0; remaining--) {
      const key = this.readString(this.readByte())
      attrs[key] = this.readString(this.readByte())
    }
    const content = (size & 1) === 0 ? this.readContent() : undefined
    return { tag, attrs, content }
  }

  private readContent(): NodeContent {
    const tag = this.readByte()
    switch (tag) {
      case Tag.ListEmpty:
        return undefined
      case Tag.List8:
      case Tag.List16: {
        const children: BinaryNode[] = []
        for (let remaining = this.readListSize(tag); remaining > 0; remaining--) {
          children.push(this.readNode())
        }
        return children
      }
      case Tag.Binary8:
      case Tag.Binary20:
      case Tag.Binary32: {
        const length = this.readLength(tag)
        const start = this.advance(length)
        return this.buffer.subarray(start, start + length)
      }
      default:
        return this.readString(tag)
    }
  }

  private readString(tag: number): string {
    if (tag > 0 && tag < Tag.Dictionary0) return SINGLE_BYTE_TOKENS[tag - 1]
    switch (tag) {
      case Tag.ListEmpty:
        return ''
      case Tag.Dictionary0:
      case Tag.Dictionary0 + 1:
      case Tag.Dictionary0 + 2:
      case Tag.Dictionary3:
        return DOUBLE_BYTE_TOKENS[tag - Tag.Dictionary0][this.readByte()]
      case Tag.Binary8:
      case Tag.Binary20:
      case Tag.Binary32: {
        const length = this.readLength(tag)
        const start = this.advance(length)
        return this.buffer.toString('utf8', start, start + length)
      }
      case Tag.Nibble8:
        return this.readPacked(NIBBLE_CHARS)
      case Tag.Hex8:
        return this.readPacked(HEX_CHARS)
      case Tag.JidPair: {
        const user = this.readString(this.readByte())
        return formatJid(user, this.readString(this.readByte()))
      }
      case Tag.DeviceJid:
        return this.readDeviceJid()
      case Tag.MessengerJid: {
        const user = this.readString(this.readByte())
        const device = this.readUint16()
        return formatJid(user, this.readString(this.readByte()), device)
      }
      case Tag.InteropJid: {
        const user = this.readString(this.readByte())
        const device = this.readUint16()
        const integrator = this.readUint16()
        return formatJid(`${integrator}-${user}`, this.readString(this.readByte()), device)
      }
      default:
        throw malformed(`tag ${tag}`)
    }
  }

  private readDeviceJid(): string {
    const domain = this.readByte()
    const device = this.readByte()
    const user = this.readString(this.readByte())
    return formatJid(user, serverOfDomain(domain), device)
  }

  private readPacked(alphabet: Buffer): string {
    const header = this.readByte()
    const count = header & 0x7f
    const start = this.advance(count)
    for (let index = 0; index < count; index++) {
      const pair = this.buffer[start + index]
      unpacked[index * 2] = alphabet[pair >> 4]
      unpacked[index * 2 + 1] = alphabet[pair & 0x0f]
    }
    // The top bit says the last character is padding.
    return unpacked.toString('latin1', 0, count * 2 - (header >> 7))
  }

  private readListSize(tag: number): number {
    switch (tag) {
      case Tag.ListEmpty:
        return 0
      case Tag.List8:
        return this.readByte()
      case Tag.List16:
        return this.readUint16()
      default:
        throw malformed(`list tag ${tag}`)
    }
  }

  private readLength(tag: number): number {
    if (tag === Tag.Binary8) return this.readByte()
    if (tag === Tag.Binary20) {
      const start = this.advance(3)
      return this.buffer.readUIntBE(start, 3) & 0x0f_ffff
    }
    return this.buffer.readUInt32BE(this.advance(4))
  }

  private readUint16(): number {
    return this.buffer.readUInt16BE(this.advance(2))
  }

  private readByte(): number {
    return this.buffer[this.advance(1)]
  }

  private advance(length: number): number {
    const start = this.position
    if (start + length > this.buffer.length) throw malformed('truncated frame')
    this.position = start + length
    return start
  }
}

function serverOfDomain(domain: number): string {
  switch (domain) {
    case Domain.Lid:
      return Server.Lid
    case Domain.Hosted:
      return Server.Hosted
    case Domain.HostedLid:
      return Server.HostedLid
    default:
      return Server.User
  }
}

function malformed(what: string): ArgoticError {
  return new ArgoticError('DECODE_FAILED', `Malformed node: ${what}`)
}
