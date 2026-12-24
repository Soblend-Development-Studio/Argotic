import type { KeyObject } from 'node:crypto'
import { BoundedMap } from '../bounded-map.ts'
import {
  agree,
  generateDhKeyPair,
  importPrivateKey,
  importPublicKey,
  takeDhKeyPair,
  verifyXeddsa,
  type DhKeyPair,
  type SigningKeyPair
} from '../crypto/keys.ts'
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  equalBytes,
  hkdfSha256,
  hmacSha256
} from '../crypto/primitives.ts'
import { ArgoticError, DecryptError, type DecryptFailure } from '../errors.ts'
import { ByteReader, ByteWriter } from './bytes.ts'
import {
  NO_SKIPPED_KEYS,
  messageSeed,
  nextChainKey,
  ratchetKeys,
  seek,
  type Chain,
  type RatchetKeys
} from './chain.ts'
import {
  MAC_SIZE,
  parseSignalMessage,
  prefixKey,
  writePreKeyMessage,
  writeSignalMessage,
  type PreKeyMessage,
  type SignalMessage
} from './messages.ts'

const KEY_SIZE = 32
const FORMAT_VERSION = 1
const MAX_RECEIVING_CHAINS = 5
const MAX_ARCHIVED_STATES = 10
const MAX_RECENT_RATCHETS = 1024

const FLAG_SENDING = 1
const FLAG_PENDING = 2
const FLAG_PENDING_PREKEY = 4

export interface LocalIdentity {
  readonly registrationId: number
  readonly key: SigningKeyPair
}

/** The keys a device publishes so that others can start a session with it. */
export interface PreKeyBundle {
  registrationId: number
  identityKey: Buffer
  signedPreKey: { id: number; publicKey: Buffer; signature: Buffer }
  preKey?: { id: number; publicKey: Buffer }
}

export interface EncryptedMessage {
  type: 'msg' | 'pkmsg'
  body: Buffer
}

interface SendingChain {
  publicKey: Buffer
  privateKey: Buffer
  key: Buffer
  counter: number
}

interface ReceivingChain {
  ratchetKey: Buffer
  chain: Chain
}

interface State {
  remoteRegistrationId: number
  remoteIdentity: Buffer
  /** Tells apart the sessions that a device has started with us. */
  baseKey: Buffer
  rootKey: Buffer
  previousCounter: number
  /**
   * Missing after receiving a new ratchet key. The answer to it is computed on the first message
   * sent, so a chat that only receives never pays for it.
   */
  sending: SendingChain | undefined
  /** The newest is the last one. */
  receiving: ReceivingChain[]
  /** Prekeys used to start the session, repeated in every message until the other side answers. */
  pending: { signedPreKeyId: number; preKeyId: number | undefined } | undefined
}

const writer = new ByteWriter()

/**
 * The key objects of the last ratchets that were started, by public key, because the other side
 * normally answers soon and importing a key costs as much as using it. Each one takes twice the
 * memory of a session, so they are not kept there.
 */
const recentRatchets = new BoundedMap<KeyObject>(MAX_RECENT_RATCHETS)

/**
 * A Signal session with one device. Between operations it only holds its serialized form: the store
 * needs it after every message anyway, and thousands of idle sessions cost a few hundred bytes each.
 */
export class SignalSession {
  private bytes: Buffer

  private constructor(bytes: Buffer) {
    this.bytes = bytes
  }

  static restore(bytes: Buffer): SignalSession {
    if (bytes[0] !== FORMAT_VERSION) {
      throw new ArgoticError('STORE_FAILED', 'A stored Signal session has an unknown format')
    }
    return new SignalSession(bytes)
  }

  /** Starts a session with a device from its published keys. */
  static initiate(identity: LocalIdentity, bundle: PreKeyBundle): SignalSession {
    const { signedPreKey, preKey, identityKey } = bundle
    if (!verifyXeddsa(identityKey, prefixKey(signedPreKey.publicKey), signedPreKey.signature)) {
      throw new ArgoticError('SEND_FAILED', 'A published prekey has an invalid signature')
    }
    const base = generateDhKeyPair()
    const remoteSigned = importPublicKey(signedPreKey.publicKey)
    const secrets = [
      agree(identity.key.handle, remoteSigned),
      agree(base.handle, importPublicKey(identityKey)),
      agree(base.handle, remoteSigned)
    ]
    if (preKey) secrets.push(agree(base.handle, importPublicKey(preKey.publicKey)))
    const { rootKey, chainKey } = agreedKeys(secrets)
    const state: State = {
      remoteRegistrationId: bundle.registrationId,
      remoteIdentity: identityKey,
      baseKey: base.publicKey,
      rootKey,
      previousCounter: 0,
      sending: undefined,
      receiving: [
        {
          ratchetKey: signedPreKey.publicKey,
          chain: { key: chainKey, counter: 0, skipped: NO_SKIPPED_KEYS }
        }
      ],
      pending: { signedPreKeyId: signedPreKey.id, preKeyId: preKey?.id }
    }
    return new SignalSession(serialize(state, []))
  }

  /**
   * Accepts a session started by another device and decrypts its first message. `previous` is what
   * there was with that device; it is not modified.
   */
  static accept(
    identity: LocalIdentity,
    message: PreKeyMessage,
    signedPreKey: DhKeyPair,
    preKey: DhKeyPair | undefined,
    previous: SignalSession | undefined
  ): { session: SignalSession; plaintext: Buffer } {
    let secrets: Buffer[]
    try {
      const remoteBase = importPublicKey(message.baseKey)
      secrets = [
        agree(signedPreKey.handle, importPublicKey(message.identityKey)),
        agree(identity.key.handle, remoteBase),
        agree(signedPreKey.handle, remoteBase)
      ]
      if (preKey) secrets.push(agree(preKey.handle, remoteBase))
    } catch (cause) {
      throw new DecryptError('malformed', 'The message has an invalid public key', { cause })
    }
    const { rootKey, chainKey } = agreedKeys(secrets)
    const state: State = {
      remoteRegistrationId: message.registrationId,
      remoteIdentity: message.identityKey,
      baseKey: message.baseKey,
      rootKey,
      previousCounter: 0,
      sending: {
        publicKey: signedPreKey.publicKey,
        privateKey: signedPreKey.privateKey,
        key: chainKey,
        counter: 0
      },
      receiving: [],
      pending: undefined
    }
    const inner = parseSignalMessage(message.message)
    const outcome = decryptWith(state, inner, identity, signedPreKey.handle)
    if (typeof outcome === 'string') throw failure(outcome)
    const archived = previous ? splitStates(previous.bytes) : []
    return { session: new SignalSession(serialize(state, archived)), plaintext: outcome }
  }

  /** What has to be stored. It changes with every message. */
  get serialized(): Buffer {
    return this.bytes
  }

  get remoteIdentity(): Buffer {
    return this.open().current.remoteIdentity
  }

  get remoteRegistrationId(): number {
    return this.open().current.remoteRegistrationId
  }

  /** Whether the session was started by the message that carries this key. */
  startedBy(baseKey: Buffer): boolean {
    return splitStates(this.bytes).some(state => parseState(state).baseKey.equals(baseKey))
  }

  encrypt(identity: LocalIdentity, plaintext: Uint8Array): EncryptedMessage {
    const { current, archived } = this.open()
    const sending = current.sending ?? answerRatchet(current)
    const { cipherKey, macKey, iv } = messageKeys(messageSeed(sending.key))
    const body = writeSignalMessage(
      sending.publicKey,
      sending.counter,
      current.previousCounter,
      aesCbcEncrypt(cipherKey, iv, plaintext)
    )
    const macStart = body.length - MAC_SIZE
    const { publicKey } = identity.key
    body.set(
      messageMac(macKey, publicKey, current.remoteIdentity, body.subarray(0, macStart)),
      macStart
    )
    sending.key = nextChainKey(sending.key)
    sending.counter++
    this.bytes = serialize(current, archived)

    if (!current.pending) return { type: 'msg', body }
    const wrapped = writePreKeyMessage({
      ...current.pending,
      registrationId: identity.registrationId,
      baseKey: current.baseKey,
      identityKey: publicKey,
      message: body
    })
    return { type: 'pkmsg', body: wrapped }
  }

  decrypt(identity: LocalIdentity, body: Buffer): Buffer {
    const message = parseSignalMessage(body)
    const [newest, ...archived] = splitStates(this.bytes)
    const current = parseState(newest)
    const outcome = decryptWith(current, message, identity)
    if (typeof outcome !== 'string') {
      this.bytes = serialize(current, archived)
      return outcome
    }
    // The other side may still be using a session that we replaced. It becomes the current one.
    for (const bytes of archived) {
      const state = parseState(bytes)
      const plaintext = decryptWith(state, message, identity)
      if (typeof plaintext === 'string') continue
      this.bytes = serialize(state, [newest, ...archived.filter(other => other !== bytes)])
      return plaintext
    }
    throw failure(outcome)
  }

  private open(): { current: State; archived: Buffer[] } {
    const [current, ...archived] = splitStates(this.bytes)
    return { current: parseState(current), archived }
  }
}

function answerRatchet(state: State): SendingChain {
  const { publicKey, privateKey, handle } = takeDhKeyPair()
  const { ratchetKey } = state.receiving[state.receiving.length - 1]
  const secret = agree(handle, importPublicKey(ratchetKey))
  const { rootKey, chainKey } = ratchetKeys(state.rootKey, secret)
  recentRatchets.set(nameOf(publicKey), handle)
  state.rootKey = rootKey
  state.sending = { publicKey, privateKey, key: chainKey, counter: 0 }
  return state.sending
}

/** Changes `state` only if the message is authentic. */
function decryptWith(
  state: State,
  message: SignalMessage,
  identity: LocalIdentity,
  ratchetHandle?: KeyObject
): Buffer | DecryptFailure {
  let receiving = state.receiving.find(({ ratchetKey }) => ratchetKey.equals(message.ratchetKey))
  let ratchet: RatchetKeys | undefined
  if (!receiving) {
    // Nobody can have answered a key that was never sent.
    if (!state.sending) return 'bad-mac'
    try {
      const { publicKey, privateKey } = state.sending
      const handle =
        ratchetHandle ??
        recentRatchets.get(nameOf(publicKey)) ??
        importPrivateKey(privateKey, publicKey)
      ratchet = ratchetKeys(state.rootKey, agree(handle, importPublicKey(message.ratchetKey)))
    } catch {
      return 'malformed'
    }
    receiving = {
      ratchetKey: message.ratchetKey,
      chain: { key: ratchet.chainKey, counter: 0, skipped: NO_SKIPPED_KEYS }
    }
  }

  const found = seek(receiving.chain, message.counter)
  if (typeof found === 'string') return found
  const { cipherKey, macKey, iv } = messageKeys(found.seed)
  const mac = messageMac(macKey, state.remoteIdentity, identity.key.publicKey, message.signed)
  if (!equalBytes(mac, message.mac)) return 'bad-mac'
  const plaintext = aesCbcDecrypt(cipherKey, iv, message.ciphertext)
  if (!plaintext) return 'malformed'

  if (ratchet) {
    state.rootKey = ratchet.rootKey
    state.previousCounter = Math.max(0, state.sending!.counter - 1)
    recentRatchets.delete(nameOf(state.sending!.publicKey))
    state.sending = undefined
    state.receiving.push(receiving)
    if (state.receiving.length > MAX_RECEIVING_CHAINS) state.receiving.shift()
  }
  receiving.chain = found.next
  state.pending = undefined
  return plaintext
}

function nameOf(publicKey: Buffer): string {
  return publicKey.toString('latin1')
}

function agreedKeys(secrets: Buffer[]): RatchetKeys {
  const output = hkdfSha256(
    Buffer.concat([Buffer.alloc(KEY_SIZE, 0xff), ...secrets]),
    64,
    'WhisperText'
  )
  return { rootKey: output.subarray(0, KEY_SIZE), chainKey: output.subarray(KEY_SIZE) }
}

function messageKeys(seed: Buffer): { cipherKey: Buffer; macKey: Buffer; iv: Buffer } {
  const output = hkdfSha256(seed, 80, 'WhisperMessageKeys')
  return {
    cipherKey: output.subarray(0, 32),
    macKey: output.subarray(32, 64),
    iv: output.subarray(64)
  }
}

function messageMac(
  macKey: Buffer,
  sender: Uint8Array,
  receiver: Uint8Array,
  message: Uint8Array
): Buffer {
  const input = Buffer.concat([prefixKey(sender), prefixKey(receiver), message])
  return hmacSha256(macKey, input).subarray(0, MAC_SIZE)
}

function failure(reason: DecryptFailure): DecryptError {
  const messages: Partial<Record<DecryptFailure, string>> = {
    'bad-mac': 'The message does not belong to any session with its sender',
    duplicate: 'The message was already decrypted',
    'too-far-ahead': 'Too many messages are missing before this one'
  }
  return new DecryptError(reason, messages[reason] ?? 'The message cannot be decrypted')
}

/** Archived states are carried along without being parsed. */
function serialize(current: State, archived: Buffer[]): Buffer {
  const kept = archived.slice(0, MAX_ARCHIVED_STATES)
  writer
    .reset()
    .uint8(FORMAT_VERSION)
    .uint8(1 + kept.length)
  const start = writer.openBlock()
  writeState(current)
  writer.closeBlock(start)
  for (const state of kept) writer.block(state)
  return writer.finish()
}

function splitStates(bytes: Buffer): Buffer[] {
  const reader = new ByteReader(bytes)
  reader.uint8()
  return Array.from({ length: reader.uint8() }, () => reader.block())
}

function writeState(state: State): void {
  const { sending, pending, receiving } = state
  writer
    .uint8(
      (sending ? FLAG_SENDING : 0) |
        (pending ? FLAG_PENDING : 0) |
        (pending?.preKeyId === undefined ? 0 : FLAG_PENDING_PREKEY)
    )
    .uint32(state.remoteRegistrationId)
    .bytes(state.remoteIdentity)
    .bytes(state.baseKey)
    .bytes(state.rootKey)
    .uint32(state.previousCounter)
  if (sending) {
    writer
      .bytes(sending.publicKey)
      .bytes(sending.privateKey)
      .bytes(sending.key)
      .uint32(sending.counter)
  }
  if (pending) {
    writer.uint32(pending.signedPreKeyId)
    if (pending.preKeyId !== undefined) writer.uint32(pending.preKeyId)
  }
  writer.uint8(receiving.length)
  for (const { ratchetKey, chain } of receiving) {
    writer.bytes(ratchetKey).bytes(chain.key).uint32(chain.counter).block(chain.skipped)
  }
}

function parseState(bytes: Buffer): State {
  const reader = new ByteReader(bytes)
  const flags = reader.uint8()
  const remoteRegistrationId = reader.uint32()
  const remoteIdentity = reader.bytes(KEY_SIZE)
  const baseKey = reader.bytes(KEY_SIZE)
  const rootKey = reader.bytes(KEY_SIZE)
  const previousCounter = reader.uint32()
  const sending =
    flags & FLAG_SENDING
      ? {
          publicKey: reader.bytes(KEY_SIZE),
          privateKey: reader.bytes(KEY_SIZE),
          key: reader.bytes(KEY_SIZE),
          counter: reader.uint32()
        }
      : undefined
  const pending =
    flags & FLAG_PENDING
      ? {
          signedPreKeyId: reader.uint32(),
          preKeyId: flags & FLAG_PENDING_PREKEY ? reader.uint32() : undefined
        }
      : undefined
  const receiving: ReceivingChain[] = []
  for (let remaining = reader.uint8(); remaining > 0; remaining--) {
    const ratchetKey = reader.bytes(KEY_SIZE)
    const key = reader.bytes(KEY_SIZE)
    receiving.push({
      ratchetKey,
      chain: { key, counter: reader.uint32(), skipped: reader.block() }
    })
  }
  return {
    remoteRegistrationId,
    remoteIdentity,
    baseKey,
    rootKey,
    previousCounter,
    sending,
    receiving,
    pending
  }
}
