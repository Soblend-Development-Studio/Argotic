import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  sign as ed25519Sign,
  verify as ed25519Verify,
  type KeyObject
} from 'node:crypto'
import {
  GROUP_ORDER,
  bigIntToLittleEndian,
  littleEndianToBigInt,
  modulo,
  montgomeryToEdwards,
  multiplyBase
} from './edwards.ts'
import { randomBytes, sha512 } from './primitives.ts'

const KEY_SIZE = 32
const SIGNATURE_SIZE = 64
/** What goes before the 32 bytes of a private key in PKCS #8. */
const X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const SPARE_PAIRS = 8

/** X25519 key pair for key agreement. */
export interface DhKeyPair {
  readonly publicKey: Buffer
  readonly privateKey: Buffer
  readonly handle: KeyObject
}

/** X25519 key pair that can also produce XEdDSA signatures. */
export interface SigningKeyPair extends DhKeyPair {
  /** Ed25519 seed the key comes from. Missing in keys imported from other libraries. */
  readonly seed: Buffer | undefined
  readonly signingHandle: KeyObject | undefined
}

interface OkpJwk {
  x: string
  d: string
}

// Of the formats Node.js accepts, JWK is the fastest to import and the only one to export raw keys.

export function importPrivateKey(privateKey: Uint8Array, publicKey: Uint8Array): KeyObject {
  const d = Buffer.from(privateKey).toString('base64url')
  const x = Buffer.from(publicKey).toString('base64url')
  return createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d, x }, format: 'jwk' })
}

export function importPublicKey(publicKey: Uint8Array): KeyObject {
  const x = Buffer.from(publicKey).toString('base64url')
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' })
}

export function generateDhKeyPair(): DhKeyPair {
  const { privateKey: handle } = generateKeyPairSync('x25519')
  const { x, d } = handle.export({ format: 'jwk' }) as OkpJwk
  return {
    publicKey: Buffer.from(x, 'base64url'),
    privateKey: Buffer.from(d, 'base64url'),
    handle
  }
}

const sparePairs: DhKeyPair[] = []
let isGenerating = false

/**
 * Like `generateDhKeyPair`, but the pair normally exists already, so that an answer does not have to
 * wait for it. They are generated one by one when the event loop has nothing else to do.
 */
export function takeDhKeyPair(): DhKeyPair {
  generateSpares()
  return sparePairs.pop() ?? generateDhKeyPair()
}

function generateSpares(): void {
  if (isGenerating) return
  isGenerating = true
  setImmediate(() => {
    isGenerating = false
    sparePairs.push(generateDhKeyPair())
    if (sparePairs.length < SPARE_PAIRS) generateSpares()
  })
}

export function restoreDhKeyPair(privateKey: Uint8Array): DhKeyPair {
  // A JWK needs the public key too, and since Node.js 24 it has to be the right one.
  const handle = importPkcs8(X25519_PREFIX, privateKey)
  return { publicKey: rawPublicKey(handle), privateKey: Buffer.from(privateKey), handle }
}

export function agree(privateKey: KeyObject, publicKey: KeyObject): Buffer {
  return diffieHellman({ privateKey, publicKey })
}

/**
 * XEdDSA signs with an X25519 private key, which node:crypto does not support. An Ed25519 seed gives
 * the same thing the other way round: the scalar behind it is a valid X25519 private key, and its
 * native signatures verify as XEdDSA. The specification wants the Edwards public key to have sign
 * zero, so seeds are drawn until it does.
 */
export function generateSigningKeyPair(): SigningKeyPair {
  for (;;) {
    const pair = restoreSigningKeyPair(randomBytes(KEY_SIZE))
    if (pair !== undefined) return pair
  }
}

/** Returns undefined when the Edwards public key of the seed has the wrong sign. */
export function restoreSigningKeyPair(seed: Uint8Array): SigningKeyPair | undefined {
  const signingHandle = importPkcs8(ED25519_PREFIX, seed)
  if (rawPublicKey(signingHandle)[KEY_SIZE - 1] & 0x80) return undefined
  const scalar = clamp(sha512(seed).subarray(0, KEY_SIZE))
  return { ...restoreDhKeyPair(scalar), seed: Buffer.from(seed), signingHandle }
}

/** Wraps a raw X25519 private key created by another library. */
export function importSigningKeyPair(privateKey: Uint8Array): SigningKeyPair {
  return { ...restoreDhKeyPair(privateKey), seed: undefined, signingHandle: undefined }
}

export function signXeddsa(key: SigningKeyPair, message: Uint8Array): Buffer {
  return key.signingHandle
    ? ed25519Sign(null, message, key.signingHandle)
    : signWithScalar(key.privateKey, message)
}

export function verifyXeddsa(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): boolean {
  return new XeddsaVerifier(publicKey).verify(message, signature)
}

/** Keeps the converted public key, which costs as much to compute as half a verification. */
export class XeddsaVerifier {
  private readonly edwards: Buffer
  private readonly handles: [KeyObject | undefined, KeyObject | undefined] = [undefined, undefined]

  constructor(publicKey: Uint8Array) {
    this.edwards = montgomeryToEdwards(publicKey)
  }

  verify(message: Uint8Array, signature: Uint8Array): boolean {
    if (signature.length !== SIGNATURE_SIZE) return false
    // Older libsignal versions put the sign of the Edwards key in the top bit, always free in "s".
    const sign = signature[SIGNATURE_SIZE - 1] >> 7
    const plain = Buffer.from(signature)
    plain[SIGNATURE_SIZE - 1] &= 0x7f
    return ed25519Verify(null, message, this.handle(sign), plain)
  }

  private handle(sign: number): KeyObject {
    return (this.handles[sign] ??= this.importHandle(sign))
  }

  private importHandle(sign: number): KeyObject {
    const encoded = Buffer.from(this.edwards)
    encoded[KEY_SIZE - 1] |= sign << 7
    return createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: encoded.toString('base64url') },
      format: 'jwk'
    })
  }
}

/** XEdDSA over the raw scalar. Not constant-time; only used with imported keys. */
function signWithScalar(privateKey: Uint8Array, message: Uint8Array): Buffer {
  let scalar = littleEndianToBigInt(clamp(Buffer.from(privateKey)))
  const publicKey = multiplyBase(scalar)
  if (publicKey[KEY_SIZE - 1] & 0x80) {
    publicKey[KEY_SIZE - 1] &= 0x7f
    scalar = -scalar
  }
  scalar = modulo(scalar, GROUP_ORDER)
  const prefix = Buffer.alloc(KEY_SIZE, 0xff)
  prefix[0] = 0xfe
  const secret = bigIntToLittleEndian(scalar)
  const nonce = reduceHash(prefix, secret, message, randomBytes(SIGNATURE_SIZE))
  const commitment = multiplyBase(nonce)
  const challenge = reduceHash(commitment, publicKey, message)
  const response = modulo(nonce + challenge * scalar, GROUP_ORDER)
  return Buffer.concat([commitment, bigIntToLittleEndian(response)])
}

/** Fixes the bits that X25519 fixes in every private key. */
function clamp(scalar: Buffer): Buffer {
  scalar[0] &= 0xf8
  scalar[KEY_SIZE - 1] = (scalar[KEY_SIZE - 1] & 0x7f) | 0x40
  return scalar
}

function reduceHash(...parts: Uint8Array[]): bigint {
  return modulo(littleEndianToBigInt(sha512(Buffer.concat(parts))), GROUP_ORDER)
}

function importPkcs8(prefix: Buffer, privateKey: Uint8Array): KeyObject {
  const key = Buffer.concat([prefix, privateKey])
  return createPrivateKey({ key, format: 'der', type: 'pkcs8' })
}

function rawPublicKey(handle: KeyObject): Buffer {
  const { x } = createPublicKey(handle).export({ format: 'jwk' }) as OkpJwk
  return Buffer.from(x, 'base64url')
}
