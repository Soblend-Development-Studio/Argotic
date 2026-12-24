import { ArgoticError } from '../errors.ts'
import { Domain, MAX_PACKED_LENGTH, Tag } from './format.ts'
import { Server, parseJid, type JidParts } from './jid.ts'
import type { Attributes, BinaryNode, NodeContent } from './node.ts'
import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS } from './tokens.ts'

const INITIAL_CAPACITY = 4096
const MAX_RETAINED_CAPACITY = 256 * 1024
const DOUBLE_BYTE_FLAG = 0x1_0000

/** Token to wire code: one byte, or DOUBLE_BYTE_FLAG plus dictionary and index. */
const TOKENS: ReadonlyMap<string, number> = buildTokenMap()

const NOT_PACKABLE = 0xff
const HEX_ONLY = 0x10
const NIBBLE_ONLY = 0x20
/** Four-bit value of each character, plus a flag when only one of the packings accepts it. */
const PACKED_VALUES = buildPackedValues()

let buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
let position = 0

/**
 * Encodes a stanza. The result is a view over a buffer shared by the whole process and is only
 * valid until the next call, which is enough because frames are encrypted right away.
 */
export function encodeNode(target: BinaryNode): Buffer {
  if (buffer.length > MAX_RETAINED_CAPACITY) buffer = Buffer.allocUnsafeSlow(INITIAL_CAPACITY)
  buffer[0] = 0
  position = 1
  writeNode(target)
  return buffer.subarray(0, position)
}

function writeNode({ tag, attrs, content }: BinaryNode): void {
  writeListStart(1 + 2 * countAttributes(attrs) + (content === undefined ? 0 : 1))
  writeString(tag)
  for (const key in attrs) {
    const value = attrs[key]
    if (value === undefined) continue
    writeString(key)
    writeString(value)
  }
  if (content !== undefined) writeContent(content)
}

function countAttributes(attrs: Attributes): number {
  let count = 0
  for (const key in attrs) {
    if (attrs[key] !== undefined) count++
  }
  return count
}

function writeContent(content: Exclude<NodeContent, undefined>): void {
  if (typeof content === 'string') {
    writeString(content)
  } else if (content instanceof Uint8Array) {
    ensure(content.length + 5)
    writeBinaryHeader(content.length)
    buffer.set(content, position)
    position += content.length
  } else {
    writeListStart(content.length)
    for (const child of content) writeNode(child)
  }
}

function writeListStart(size: number): void {
  ensure(3)
  if (size === 0) {
    buffer[position++] = Tag.ListEmpty
  } else if (size < 0x100) {
    buffer[position++] = Tag.List8
    buffer[position++] = size
  } else if (size < 0x1_0000) {
    buffer[position++] = Tag.List16
    position = buffer.writeUInt16BE(size, position)
  } else {
    throw new ArgoticError('INVALID_ARGUMENT', `A node cannot have ${size} children`)
  }
}

function writeString(value: string): void {
  ensure(2)
  if (value === '') {
    buffer[position++] = Tag.ListEmpty
    return
  }
  const token = TOKENS.get(value)
  if (token !== undefined) {
    if (token >= DOUBLE_BYTE_FLAG) {
      buffer[position++] = Tag.Dictionary0 + ((token >> 8) & 0xff)
    }
    buffer[position++] = token & 0xff
    return
  }
  const packing = packingOf(value)
  if (packing !== undefined) {
    writePacked(value, packing)
    return
  }
  const jid = parseJid(value)
  if (jid === undefined) writeRawString(value)
  else writeJid(jid)
}

function packingOf(value: string): number | undefined {
  if (value.length > MAX_PACKED_LENGTH) return undefined
  let seen = 0
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    const packed = code < 0x80 ? PACKED_VALUES[code] : NOT_PACKABLE
    if (packed === NOT_PACKABLE) return undefined
    seen |= packed
  }
  if ((seen & HEX_ONLY) === 0) return Tag.Nibble8
  return (seen & NIBBLE_ONLY) === 0 ? Tag.Hex8 : undefined
}

function writePacked(value: string, tag: number): void {
  const { length } = value
  ensure(2 + ((length + 1) >> 1))
  buffer[position++] = tag
  buffer[position++] = ((length + 1) >> 1) | ((length & 1) << 7)
  for (let index = 0; index < length; index += 2) {
    const high = PACKED_VALUES[value.charCodeAt(index)] & 0x0f
    const low = index + 1 < length ? PACKED_VALUES[value.charCodeAt(index + 1)] & 0x0f : 0x0f
    buffer[position++] = (high << 4) | low
  }
}

function writeJid({ user, device, server }: JidParts): void {
  ensure(8)
  const domain = domainOf(server, device)
  if (domain !== undefined) {
    buffer[position++] = Tag.DeviceJid
    buffer[position++] = domain
    buffer[position++] = device
    writeString(user)
  } else if (server === Server.Messenger) {
    buffer[position++] = Tag.MessengerJid
    writeString(user)
    writeUint16(device)
    writeString(server)
  } else if (server === Server.Interop) {
    const dash = user.indexOf('-')
    buffer[position++] = Tag.InteropJid
    writeString(user.slice(dash + 1))
    writeUint16(device)
    writeUint16(Number(user.slice(0, dash)))
    writeString(server)
  } else {
    buffer[position++] = Tag.JidPair
    writeString(user)
    writeString(server)
  }
}

/** Device JIDs have one byte for the device, so anything larger falls back to a pair. */
function domainOf(server: string, device: number): number | undefined {
  if (device > 0xff) return undefined
  switch (server) {
    case Server.User:
      return device > 0 ? Domain.User : undefined
    case Server.Lid:
      return device > 0 ? Domain.Lid : undefined
    case Server.Hosted:
      return Domain.Hosted
    case Server.HostedLid:
      return Domain.HostedLid
    default:
      return undefined
  }
}

function writeRawString(value: string): void {
  ensure(value.length * 3 + 5)
  const start = position + 2
  const length = buffer.write(value, start, 'utf8')
  if (length < 0x100) {
    buffer[position] = Tag.Binary8
    buffer[position + 1] = length
    position = start + length
    return
  }
  const headerSize = length < 0x10_0000 ? 4 : 5
  buffer.copyWithin(position + headerSize, start, start + length)
  writeBinaryHeader(length)
  position += length
}

function writeBinaryHeader(length: number): void {
  if (length < 0x100) {
    buffer[position++] = Tag.Binary8
    buffer[position++] = length
  } else if (length < 0x10_0000) {
    buffer[position++] = Tag.Binary20
    position = buffer.writeUIntBE(length, position, 3)
  } else {
    buffer[position++] = Tag.Binary32
    position = buffer.writeUInt32BE(length, position)
  }
}

function writeUint16(value: number): void {
  ensure(2)
  position = buffer.writeUInt16BE(value, position)
}

function ensure(length: number): void {
  const required = position + length
  if (required <= buffer.length) return
  const grown = Buffer.allocUnsafeSlow(Math.max(required, buffer.length * 2))
  buffer.copy(grown, 0, 0, position)
  buffer = grown
}

function buildTokenMap(): Map<string, number> {
  const tokens = new Map<string, number>()
  SINGLE_BYTE_TOKENS.forEach((token, index) => tokens.set(token, index + 1))
  DOUBLE_BYTE_TOKENS.forEach((dictionary, page) => {
    dictionary.forEach((token, index) => tokens.set(token, DOUBLE_BYTE_FLAG | (page << 8) | index))
  })
  return tokens
}

function buildPackedValues(): Uint8Array {
  const values = new Uint8Array(0x80).fill(NOT_PACKABLE)
  for (let digit = 0; digit < 10; digit++) values[0x30 + digit] = digit
  for (let letter = 0; letter < 6; letter++) values[0x41 + letter] = HEX_ONLY | (10 + letter)
  values['-'.charCodeAt(0)] = NIBBLE_ONLY | 10
  values['.'.charCodeAt(0)] = NIBBLE_ONLY | 11
  return values
}
