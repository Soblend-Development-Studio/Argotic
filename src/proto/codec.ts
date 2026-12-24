import { ArgoticError } from '../errors.ts'
import { plainObject } from '../plain-object.ts'
import { SCHEMA } from './schema.ts'
import type { Int64 } from './types.ts'
import { ProtoReader, ProtoWriter, WireType } from './wire.ts'

/** A message of the WhatsApp schema. `T` only exists for the type checker. */
export interface MessageType<T> {
  readonly name: string
  readonly _shape?: T
}

interface Field {
  readonly name: string
  readonly number: number
  readonly tag: number
  /** One of the letters documented in schema.ts, or "m" for a message. */
  readonly kind: string
  readonly wireType: number
  readonly repeated: boolean
  readonly packed: boolean
  readonly messageIndex: number
}

interface Codec {
  readonly name: string
  readonly byNumber: Field[]
  readonly byName: Map<string, Field>
  readonly Message: new () => Shape
}

type Shape = Record<string, unknown>

const MAX_DEPTH = 64

const lines = SCHEMA.split('\n')
const codecs = new Array<Codec | undefined>(lines.length)
const indexes = new Map(lines.map((line, index) => [line.slice(0, line.indexOf(' ')), index]))
const writer = new ProtoWriter()

export function messageType<T>(name: string): MessageType<T> {
  if (!indexes.has(name)) {
    throw new ArgoticError('INVALID_ARGUMENT', `Unknown protobuf message "${name}"`)
  }
  return { name }
}

export function decode<T>(type: MessageType<T>, bytes: Uint8Array): T {
  const reader = new ProtoReader(bytes)
  const message = readMessage(reader, codecAt(indexes.get(type.name)!), bytes.length, 0)
  return message as T
}

export function encode<T extends object>(type: MessageType<T>, message: T): Buffer {
  writer.reset()
  writeMessage(codecAt(indexes.get(type.name)!), message as Shape)
  return writer.finish()
}

function codecAt(index: number): Codec {
  return (codecs[index] ??= compile(lines[index]))
}

function compile(line: string): Codec {
  const [name, ...definitions] = line.split(' ')
  const byNumber: Field[] = []
  const byName = new Map<string, Field>()
  for (const definition of definitions) {
    if (definition === '') continue
    const field = compileField(definition)
    byNumber[field.number] = field
    byName.set(field.name, field)
  }
  return { name, byNumber, byName, Message: plainObject() }
}

function compileField(definition: string): Field {
  const [, digits, name, modifier, type] = /^(\d+)(\w+):([*#]?)(\w+)$/.exec(definition)!
  const number = Number(digits)
  const isMessage = /^\d/.test(type)
  const kind = isMessage ? 'm' : type
  const packed = modifier === '#'
  const wireType = wireTypeOf(kind)
  return {
    name,
    number,
    tag: (number << 3) | (packed ? WireType.Bytes : wireType),
    kind,
    wireType,
    repeated: modifier !== '',
    packed,
    messageIndex: isMessage ? Number(type) : -1
  }
}

function wireTypeOf(kind: string): number {
  switch (kind) {
    case 's':
    case 'b':
    case 'm':
      return WireType.Bytes
    case 'x':
    case 'z':
    case 'f':
      return WireType.Fixed32
    case 'X':
    case 'Z':
    case 'd':
      return WireType.Fixed64
    default:
      return WireType.Varint
  }
}

function readMessage(reader: ProtoReader, codec: Codec, end: number, depth: number): Shape {
  if (depth > MAX_DEPTH) throw new ArgoticError('DECODE_FAILED', 'Protobuf nested too deeply')
  const message = new codec.Message()
  while (reader.position < end) {
    const tag = reader.varint32()
    const wireType = tag & 7
    const field = codec.byNumber[tag >>> 3]
    if (field === undefined) reader.skip(wireType)
    else if (field.repeated) readRepeated(reader, field, wireType, message, depth)
    else if (field.wireType === wireType) message[field.name] = readValue(reader, field, depth)
    else reader.skip(wireType)
  }
  if (reader.position !== end) {
    throw new ArgoticError('DECODE_FAILED', `Malformed protobuf: ${codec.name} is truncated`)
  }
  return message
}

function readRepeated(
  reader: ProtoReader,
  field: Field,
  wireType: number,
  message: Shape,
  depth: number
): void {
  const values = (message[field.name] ??= []) as unknown[]
  if (wireType === field.wireType) {
    values.push(readValue(reader, field, depth))
  } else if (wireType === WireType.Bytes) {
    // Decoders must accept packed scalars even when the schema does not ask for them.
    const end = reader.varint32() + reader.position
    while (reader.position < end) values.push(readValue(reader, field, depth))
  } else {
    reader.skip(wireType)
  }
}

function readValue(reader: ProtoReader, field: Field, depth: number): unknown {
  switch (field.kind) {
    case 's':
      return reader.string()
    case 'b':
      return reader.bytes()
    case 'm': {
      const end = reader.varint32() + reader.position
      if (end > reader.buffer.length) {
        throw new ArgoticError('DECODE_FAILED', `Malformed protobuf: ${field.name} is truncated`)
      }
      return readMessage(reader, codecAt(field.messageIndex), end, depth + 1)
    }
    case 'B':
      return reader.varint32() !== 0
    case 'i':
      return reader.varint32() | 0
    case 'u':
      return reader.varint32()
    case 'I':
      return reader.varint64(true)
    case 'U':
      return reader.varint64(false)
    case 'x':
      return reader.fixed32()
    case 'z':
      return reader.fixed32() | 0
    case 'X':
      return reader.fixed64(false)
    case 'Z':
      return reader.fixed64(true)
    case 'f':
      return reader.float()
    default:
      return reader.double()
  }
}

function writeMessage(codec: Codec, message: Shape): void {
  // Walking the keys that are present is far cheaper than probing the hundred fields of Message.
  const fields: Field[] = []
  let sorted = true
  for (const key in message) {
    if (message[key] === undefined || message[key] === null) continue
    const field = codec.byName.get(key)
    if (field === undefined) {
      throw new ArgoticError('INVALID_ARGUMENT', `${codec.name} has no field "${key}"`)
    }
    if (fields.length > 0 && field.number < fields[fields.length - 1].number) sorted = false
    fields.push(field)
  }
  if (!sorted) fields.sort((left, right) => left.number - right.number)

  for (const field of fields) {
    const value = message[field.name]
    if (!field.repeated) {
      writer.varint32(field.tag)
      writeValue(field, value)
    } else if (field.packed) {
      writePacked(field, value as unknown[])
    } else {
      for (const item of value as unknown[]) {
        writer.varint32(field.tag)
        writeValue(field, item)
      }
    }
  }
}

function writePacked(field: Field, values: unknown[]): void {
  if (values.length === 0) return
  writer.varint32(field.tag)
  const start = writer.begin()
  for (const value of values) writeValue(field, value)
  writer.end(start)
}

function writeValue(field: Field, value: unknown): void {
  switch (field.kind) {
    case 's':
      writer.string(value as string)
      break
    case 'b':
      writer.bytes(value as Uint8Array)
      break
    case 'm': {
      const start = writer.begin()
      writeMessage(codecAt(field.messageIndex), value as Shape)
      writer.end(start)
      break
    }
    case 'B':
      writer.varint32(value ? 1 : 0)
      break
    case 'i':
      writer.int32(value as number)
      break
    case 'u':
      writer.varint32(value as number)
      break
    case 'I':
    case 'U':
      writer.varint64(value as Int64)
      break
    case 'x':
    case 'z':
      writer.fixed32(value as number)
      break
    case 'X':
    case 'Z':
      writer.fixed64(value as Int64)
      break
    case 'f':
      writer.float(value as number)
      break
    default:
      writer.double(value as number)
  }
}
