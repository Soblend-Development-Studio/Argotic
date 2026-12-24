import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hash,
  hkdfSync,
  randomFillSync,
  timingSafeEqual,
  type CipherGCMTypes
} from 'node:crypto'

const GCM: CipherGCMTypes = 'aes-256-gcm'
const CBC = 'aes-256-cbc'
const BLOCK_SIZE = 16
const EMPTY = Buffer.alloc(0)

export const GCM_TAG_SIZE = 16

// Asking node:crypto for a binary string and copying it into a pooled buffer is faster than letting
// it allocate a Buffer per digest: 0.74 µs against 1.39 µs for a hash of 120 bytes.

export function sha256(data: Uint8Array | string): Buffer {
  return Buffer.from(hash('sha256', data, 'binary'), 'latin1')
}

export function sha512(data: Uint8Array): Buffer {
  return Buffer.from(hash('sha512', data, 'binary'), 'latin1')
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return Buffer.from(createHmac('sha256', key).update(data).digest('binary'), 'latin1')
}

export function hmacSha512(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac('sha512', key).update(data).digest()
}

export function hkdfSha256(
  secret: Uint8Array,
  length: number,
  info: Uint8Array | string,
  salt: Uint8Array = EMPTY
): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, info, length))
}

/** Returns the ciphertext followed by the authentication tag. */
export function aesGcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  additionalData?: Uint8Array
): Buffer {
  const cipher = createCipheriv(GCM, key, iv)
  if (additionalData) cipher.setAAD(additionalData)
  const ciphertext = cipher.update(plaintext)
  cipher.final()
  return Buffer.concat([ciphertext, cipher.getAuthTag()])
}

/** Expects the authentication tag at the end of `sealed`. Throws if it does not match. */
export function aesGcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  sealed: Uint8Array,
  additionalData?: Uint8Array
): Buffer {
  const tagStart = sealed.length - GCM_TAG_SIZE
  const decipher = createDecipheriv(GCM, key, iv)
  if (additionalData) decipher.setAAD(additionalData)
  decipher.setAuthTag(sealed.subarray(tagStart))
  const plaintext = decipher.update(sealed.subarray(0, tagStart))
  decipher.final()
  return plaintext
}

export function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Buffer {
  // Adding the PKCS#7 padding here makes update() return everything, so final() is not needed.
  const padding = BLOCK_SIZE - (plaintext.length % BLOCK_SIZE)
  const padded = Buffer.allocUnsafe(plaintext.length + padding)
  padded.set(plaintext)
  padded.fill(padding, plaintext.length)
  return createCipheriv(CBC, key, iv).update(padded)
}

/** Returns undefined when the ciphertext is misaligned or its padding is not valid. */
export function aesCbcDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array
): Buffer | undefined {
  if (ciphertext.length === 0 || ciphertext.length % BLOCK_SIZE !== 0) return undefined
  const plaintext = createDecipheriv(CBC, key, iv).setAutoPadding(false).update(ciphertext)
  const padding = plaintext[plaintext.length - 1]
  if (padding === 0 || padding > BLOCK_SIZE) return undefined
  for (let index = plaintext.length - padding; index < plaintext.length; index++) {
    if (plaintext[index] !== padding) return undefined
  }
  return plaintext.subarray(0, plaintext.length - padding)
}

/** AES-CTR is its own inverse. */
export function aesCtr(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Buffer {
  return createCipheriv('aes-256-ctr', key, iv).update(data)
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

const RANDOM_POOL_SIZE = 8192
const randomPool = Buffer.allocUnsafeSlow(RANDOM_POOL_SIZE)
let randomOffset = RANDOM_POOL_SIZE

/** Random bytes served from a pool. What is handed out is wiped from it. */
export function randomBytes(length: number): Buffer {
  const output = Buffer.allocUnsafe(length)
  if (length > RANDOM_POOL_SIZE) return randomFillSync(output)
  if (randomOffset + length > RANDOM_POOL_SIZE) {
    randomFillSync(randomPool)
    randomOffset = 0
  }
  const end = randomOffset + length
  randomPool.copy(output, 0, randomOffset, end)
  randomPool.fill(0, randomOffset, end)
  randomOffset = end
  return output
}
