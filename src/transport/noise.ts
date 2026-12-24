import { createCipheriv, createDecipheriv, createSecretKey, type KeyObject } from 'node:crypto'
import {
  GCM_TAG_SIZE,
  aesGcmDecrypt,
  aesGcmEncrypt,
  hkdfSha256,
  sha256
} from '../crypto/primitives.ts'

const HASH_SIZE = 32
const COUNTER_OFFSET = 8

/**
 * `XX` serves to talk to a server for the first time. `IK` saves a round trip, but the client has to
 * know the key of the server. If it is no longer that one, `XXfallback` continues from there.
 */
export type NoisePattern = 'XX' | 'IK' | 'XXfallback'

/** Symmetric state of the Noise handshake, common to both sides. */
export class NoiseHandshake {
  private hash: Buffer
  private chainingKey: Buffer
  private key: Buffer
  private counter = 0

  constructor(pattern: NoisePattern, prologue: Uint8Array) {
    const name = Buffer.from(`Noise_${pattern}_25519_AESGCM_SHA256`)
    // Noise only hashes the names that are longer than a hash. The rest are filled with zeros.
    this.hash = name.length > HASH_SIZE ? sha256(name) : Buffer.concat([name], HASH_SIZE)
    this.chainingKey = this.hash
    this.key = this.hash
    this.mixHash(prologue)
  }

  mixHash(data: Uint8Array): void {
    this.hash = sha256(Buffer.concat([this.hash, data]))
  }

  mixKey(sharedSecret: Uint8Array): void {
    const output = hkdfSha256(sharedSecret, 64, '', this.chainingKey)
    this.chainingKey = output.subarray(0, 32)
    this.key = output.subarray(32)
    this.counter = 0
  }

  encrypt(plaintext: Uint8Array): Buffer {
    const sealed = aesGcmEncrypt(this.key, this.nextNonce(), plaintext, this.hash)
    this.mixHash(sealed)
    return sealed
  }

  decrypt(sealed: Uint8Array): Buffer {
    const plaintext = aesGcmDecrypt(this.key, this.nextNonce(), sealed, this.hash)
    this.mixHash(sealed)
    return plaintext
  }

  /** Keys of the two directions: first the initiator's, then the responder's. */
  split(): [FrameCipher, FrameCipher] {
    const output = hkdfSha256(Buffer.alloc(0), 64, '', this.chainingKey)
    return [new FrameCipher(output.subarray(0, 32)), new FrameCipher(output.subarray(32))]
  }

  private nextNonce(): Buffer {
    const nonce = Buffer.alloc(12)
    nonce.writeUInt32BE(this.counter++, COUNTER_OFFSET)
    return nonce
  }
}

/** AES-256-GCM with a counter as nonce, for one direction of an established connection. */
export class FrameCipher {
  static readonly OVERHEAD = GCM_TAG_SIZE

  private readonly key: KeyObject
  private readonly nonce = Buffer.alloc(12)
  private counter = 0

  constructor(key: Uint8Array) {
    this.key = createSecretKey(key)
  }

  /** Writes the ciphertext and its tag at `offset`. */
  sealInto(plaintext: Uint8Array, target: Buffer, offset: number): void {
    const cipher = createCipheriv('aes-256-gcm', this.key, this.nextNonce())
    target.set(cipher.update(plaintext), offset)
    cipher.final()
    target.set(cipher.getAuthTag(), offset + plaintext.length)
  }

  /** Returns a new buffer, so `sealed` can be reused. Throws if the tag does not match. */
  open(sealed: Buffer): Buffer {
    const tagStart = sealed.length - GCM_TAG_SIZE
    const decipher = createDecipheriv('aes-256-gcm', this.key, this.nextNonce())
    decipher.setAuthTag(sealed.subarray(tagStart))
    const plaintext = decipher.update(sealed.subarray(0, tagStart))
    decipher.final()
    return plaintext
  }

  private nextNonce(): Buffer {
    // Throws after 2^32 frames instead of repeating a nonce.
    this.nonce.writeUInt32BE(this.counter++, COUNTER_OFFSET)
    return this.nonce
  }
}
