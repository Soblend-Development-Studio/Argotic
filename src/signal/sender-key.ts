import {
  XeddsaVerifier,
  generateSigningKeyPair,
  restoreSigningKeyPair,
  signXeddsa,
  type SigningKeyPair
} from '../crypto/keys.ts'
import { aesCbcDecrypt, aesCbcEncrypt, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import { ArgoticError, DecryptError } from '../errors.ts'
import { ByteReader, ByteWriter } from './bytes.ts'
import { NO_SKIPPED_KEYS, messageSeed, nextChainKey, seek, type Chain } from './chain.ts'
import {
  SIGNATURE_SIZE,
  parseSenderKeyMessage,
  writeSenderKeyDistribution,
  writeSenderKeyMessage,
  type SenderKeyDistribution
} from './messages.ts'

const KEY_SIZE = 32
const FORMAT_VERSION = 1
/** A device replaces its key when somebody leaves the group; old messages may still be on the way. */
const MAX_STATES = 5

const writer = new ByteWriter()

/** The key this account encrypts with in one group. */
export class OutgoingSenderKey {
  private readonly keyId: number
  private readonly signingKey: SigningKeyPair
  private chainKey: Buffer
  private iteration: number

  private constructor(
    keyId: number,
    signingKey: SigningKeyPair,
    chainKey: Buffer,
    iteration: number
  ) {
    this.keyId = keyId
    this.signingKey = signingKey
    this.chainKey = chainKey
    this.iteration = iteration
  }

  static create(): OutgoingSenderKey {
    const keyId = randomBytes(4).readUInt32BE() >>> 1
    return new OutgoingSenderKey(keyId, generateSigningKeyPair(), randomBytes(KEY_SIZE), 0)
  }

  static restore(bytes: Buffer): OutgoingSenderKey {
    const reader = openRecord(bytes)
    const keyId = reader.uint32()
    const signingKey = restoreSigningKeyPair(reader.bytes(KEY_SIZE))!
    return new OutgoingSenderKey(keyId, signingKey, reader.bytes(KEY_SIZE), reader.uint32())
  }

  serialize(): Buffer {
    return writer
      .reset()
      .uint8(FORMAT_VERSION)
      .uint32(this.keyId)
      .bytes(this.signingKey.seed!)
      .bytes(this.chainKey)
      .uint32(this.iteration)
      .finish()
  }

  /** What another device needs to read the messages sent from now on. */
  distribution(): Buffer {
    return writeSenderKeyDistribution({
      keyId: this.keyId,
      iteration: this.iteration,
      chainKey: this.chainKey,
      signingKey: this.signingKey.publicKey
    })
  }

  encrypt(plaintext: Uint8Array): Buffer {
    const { cipherKey, iv } = groupKeys(messageSeed(this.chainKey))
    const ciphertext = aesCbcEncrypt(cipherKey, iv, plaintext)
    const body = writeSenderKeyMessage(this.keyId, this.iteration, ciphertext)
    const signatureStart = body.length - SIGNATURE_SIZE
    body.set(signXeddsa(this.signingKey, body.subarray(0, signatureStart)), signatureStart)
    this.chainKey = nextChainKey(this.chainKey)
    this.iteration++
    return body
  }
}

interface ReceivedState {
  keyId: number
  signingKey: Buffer
  chain: Chain
}

/** The keys that one device of a participant has used in one group, serialized while idle. */
export class IncomingSenderKey {
  private bytes: Buffer
  private verifier: XeddsaVerifier | undefined
  private verifierKey: Buffer | undefined

  private constructor(bytes: Buffer) {
    this.bytes = bytes
  }

  static create(distribution: SenderKeyDistribution): IncomingSenderKey {
    return new IncomingSenderKey(serialize([stateFrom(distribution)]))
  }

  static restore(bytes: Buffer): IncomingSenderKey {
    openRecord(bytes)
    return new IncomingSenderKey(bytes)
  }

  get serialized(): Buffer {
    return this.bytes
  }

  /** Adds a key. Receiving again one that is known must not rewind it. */
  add(distribution: SenderKeyDistribution): void {
    const states = parse(this.bytes)
    const known = states.find(
      ({ keyId, signingKey }) =>
        keyId === distribution.keyId && signingKey.equals(distribution.signingKey)
    )
    const others = states.filter(({ keyId }) => keyId !== distribution.keyId)
    this.bytes = serialize([known ?? stateFrom(distribution), ...others].slice(0, MAX_STATES))
  }

  decrypt(body: Buffer): Buffer {
    const message = parseSenderKeyMessage(body)
    const states = parse(this.bytes)
    const state = states.find(({ keyId }) => keyId === message.keyId)
    if (!state) throw new DecryptError('no-sender-key', 'The message uses an unknown group key')
    if (!this.verifierOf(state.signingKey).verify(message.signed, message.signature)) {
      throw new DecryptError('bad-mac', 'The signature of the group message is not valid')
    }
    const found = seek(state.chain, message.iteration)
    if (found === 'duplicate') throw new DecryptError(found, 'The message was already decrypted')
    if (found === 'too-far-ahead') {
      throw new DecryptError(found, 'Too many messages are missing before this one')
    }
    const { cipherKey, iv } = groupKeys(found.seed)
    const plaintext = aesCbcDecrypt(cipherKey, iv, message.ciphertext)
    if (!plaintext) throw new DecryptError('malformed', 'The group message has invalid padding')
    state.chain = found.next
    this.bytes = serialize(states)
    return plaintext
  }

  private verifierOf(signingKey: Buffer): XeddsaVerifier {
    if (!this.verifier || !this.verifierKey?.equals(signingKey)) {
      this.verifier = new XeddsaVerifier(signingKey)
      this.verifierKey = Buffer.from(signingKey)
    }
    return this.verifier
  }
}

function stateFrom({
  keyId,
  signingKey,
  chainKey,
  iteration
}: SenderKeyDistribution): ReceivedState {
  return {
    keyId,
    signingKey,
    chain: { key: chainKey, counter: iteration, skipped: NO_SKIPPED_KEYS }
  }
}

function groupKeys(seed: Buffer): { cipherKey: Buffer; iv: Buffer } {
  const output = hkdfSha256(seed, 48, 'WhisperGroup')
  return { iv: output.subarray(0, 16), cipherKey: output.subarray(16) }
}

function openRecord(bytes: Buffer): ByteReader {
  const reader = new ByteReader(bytes)
  if (reader.uint8() !== FORMAT_VERSION) {
    throw new ArgoticError('STORE_FAILED', 'A stored group key has an unknown format')
  }
  return reader
}

function serialize(states: ReceivedState[]): Buffer {
  writer.reset().uint8(FORMAT_VERSION).uint8(states.length)
  for (const { keyId, signingKey, chain } of states) {
    writer
      .uint32(keyId)
      .bytes(signingKey)
      .bytes(chain.key)
      .uint32(chain.counter)
      .block(chain.skipped)
  }
  return writer.finish()
}

function parse(bytes: Buffer): ReceivedState[] {
  const reader = openRecord(bytes)
  return Array.from({ length: reader.uint8() }, () => {
    const keyId = reader.uint32()
    const signingKey = reader.bytes(KEY_SIZE)
    const key = reader.bytes(KEY_SIZE)
    return { keyId, signingKey, chain: { key, counter: reader.uint32(), skipped: reader.block() } }
  })
}
