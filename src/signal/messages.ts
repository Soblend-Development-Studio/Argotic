import { DecryptError } from '../errors.ts'
import { ProtoReader } from '../proto/wire.ts'

/** Version 3 of the protocol, both as the version used and as the newest supported. */
const VERSION_BYTE = 0x33
const KEY_PREFIX = 5
const PREFIXED_KEY_SIZE = 33

export const MAC_SIZE = 8
export const SIGNATURE_SIZE = 64

export interface SignalMessage {
  ratchetKey: Buffer
  counter: number
  ciphertext: Buffer
  /** What the MAC covers. */
  signed: Buffer
  mac: Buffer
}

export interface PreKeyMessage {
  registrationId: number
  preKeyId: number | undefined
  signedPreKeyId: number
  baseKey: Buffer
  identityKey: Buffer
  message: Buffer
}

export interface SenderKeyMessage {
  keyId: number
  iteration: number
  ciphertext: Buffer
  /** What the signature covers. */
  signed: Buffer
  signature: Buffer
}

export interface SenderKeyDistribution {
  keyId: number
  iteration: number
  chainKey: Buffer
  signingKey: Buffer
}

/** Public keys travel with a type byte in front, in messages and in signatures. */
export function prefixKey(publicKey: Uint8Array): Buffer {
  const output = Buffer.allocUnsafe(PREFIXED_KEY_SIZE)
  output[0] = KEY_PREFIX
  output.set(publicKey, 1)
  return output
}

export function parseSignalMessage(body: Buffer): SignalMessage {
  const signed = body.subarray(0, Math.max(0, body.length - MAC_SIZE))
  const fields = readFields(signed)
  return {
    ratchetKey: publicKey(fields, 1),
    counter: integer(fields, 2),
    ciphertext: bytes(fields, 4),
    signed,
    mac: body.subarray(signed.length)
  }
}

export function parsePreKeyMessage(body: Buffer): PreKeyMessage {
  const fields = readFields(body)
  return {
    preKeyId: fields[1] === undefined ? undefined : integer(fields, 1),
    baseKey: publicKey(fields, 2),
    identityKey: publicKey(fields, 3),
    message: bytes(fields, 4),
    registrationId: fields[5] === undefined ? 0 : integer(fields, 5),
    signedPreKeyId: integer(fields, 6)
  }
}

/** Which one-time key of ours a first message uses. Undefined if none, or if it is malformed. */
export function preKeyIdOf(body: Buffer): string | undefined {
  try {
    return parsePreKeyMessage(body).preKeyId?.toString()
  } catch {
    return undefined
  }
}

export function parseSenderKeyMessage(body: Buffer): SenderKeyMessage {
  const signed = body.subarray(0, Math.max(0, body.length - SIGNATURE_SIZE))
  const fields = readFields(signed)
  return {
    keyId: integer(fields, 1),
    iteration: integer(fields, 2),
    ciphertext: bytes(fields, 3),
    signed,
    signature: body.subarray(signed.length)
  }
}

export function parseSenderKeyDistribution(body: Buffer): SenderKeyDistribution {
  const fields = readFields(body)
  const chainKey = bytes(fields, 3)
  if (chainKey.length !== 32) throw malformed('chain key')
  return {
    keyId: integer(fields, 1),
    iteration: integer(fields, 2),
    chainKey,
    signingKey: publicKey(fields, 4)
  }
}

/** Leaves room for the MAC at the end. */
export function writeSignalMessage(
  ratchetKey: Uint8Array,
  counter: number,
  previousCounter: number,
  ciphertext: Uint8Array
): Buffer {
  return writeMessage(
    [
      [1, ratchetKey, true],
      [2, counter],
      [3, previousCounter],
      [4, ciphertext]
    ],
    MAC_SIZE
  )
}

export function writePreKeyMessage(message: PreKeyMessage): Buffer {
  return writeMessage(
    [
      [1, message.preKeyId],
      [2, message.baseKey, true],
      [3, message.identityKey, true],
      [4, message.message],
      [5, message.registrationId],
      [6, message.signedPreKeyId]
    ],
    0
  )
}

/** Leaves room for the signature at the end. */
export function writeSenderKeyMessage(
  keyId: number,
  iteration: number,
  ciphertext: Uint8Array
): Buffer {
  return writeMessage(
    [
      [1, keyId],
      [2, iteration],
      [3, ciphertext]
    ],
    SIGNATURE_SIZE
  )
}

export function writeSenderKeyDistribution(distribution: SenderKeyDistribution): Buffer {
  return writeMessage(
    [
      [1, distribution.keyId],
      [2, distribution.iteration],
      [3, distribution.chainKey],
      [4, distribution.signingKey, true]
    ],
    0
  )
}

type OutgoingField = [number: number, value: number | Uint8Array | undefined, isKey?: boolean]

/** These messages are few and fixed, so they are laid out in one buffer of the exact size. */
function writeMessage(fields: OutgoingField[], trailer: number): Buffer {
  let size = 1 + trailer
  for (const [, value, isKey] of fields) {
    if (value === undefined) continue
    if (typeof value === 'number') size += 1 + varintSize(value)
    else if (isKey) size += 2 + PREFIXED_KEY_SIZE
    else size += 1 + varintSize(value.length) + value.length
  }
  const output = Buffer.allocUnsafe(size)
  output[0] = VERSION_BYTE
  let position = 1
  for (const [number, value, isKey] of fields) {
    if (value === undefined) continue
    if (typeof value === 'number') {
      output[position++] = number << 3
      position = writeVarint(output, position, value)
      continue
    }
    output[position++] = (number << 3) | 2
    position = writeVarint(output, position, value.length + (isKey ? 1 : 0))
    if (isKey) output[position++] = KEY_PREFIX
    output.set(value, position)
    position += value.length
  }
  return output
}

function varintSize(value: number): number {
  let size = 1
  for (let rest = value >>> 7; rest > 0; rest >>>= 7) size++
  return size
}

function writeVarint(target: Buffer, start: number, value: number): number {
  let position = start
  let rest = value >>> 0
  while (rest >= 0x80) {
    target[position++] = (rest & 0x7f) | 0x80
    rest >>>= 7
  }
  target[position++] = rest
  return position
}

type IncomingFields = (number | Buffer | undefined)[]

function readFields(body: Buffer): IncomingFields {
  if (body.length < 2) throw malformed('message')
  if (body[0] >> 4 !== 3) throw malformed(`version ${body[0] >> 4}`)
  const reader = new ProtoReader(body.subarray(1))
  const fields: IncomingFields = []
  try {
    while (reader.position < reader.buffer.length) {
      const tag = reader.varint32()
      const wireType = tag & 7
      if (wireType === 0) fields[tag >>> 3] = reader.varint32()
      else if (wireType === 2) fields[tag >>> 3] = reader.bytes()
      else reader.skip(wireType)
    }
  } catch (cause) {
    throw new DecryptError('malformed', 'Malformed Signal message', { cause })
  }
  return fields
}

function integer(fields: IncomingFields, number: number): number {
  const value = fields[number]
  if (typeof value !== 'number') throw malformed(`field ${number}`)
  return value
}

function bytes(fields: IncomingFields, number: number): Buffer {
  const value = fields[number]
  if (value === undefined || typeof value === 'number') throw malformed(`field ${number}`)
  return value
}

function publicKey(fields: IncomingFields, number: number): Buffer {
  const value = bytes(fields, number)
  if (value.length !== PREFIXED_KEY_SIZE || value[0] !== KEY_PREFIX) throw malformed('public key')
  return value.subarray(1)
}

function malformed(what: string): DecryptError {
  return new DecryptError('malformed', `Malformed Signal message: ${what}`)
}
