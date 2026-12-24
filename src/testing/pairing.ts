import { createHmac, pbkdf2Sync } from 'node:crypto'
import { bytesOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import {
  agree,
  generateDhKeyPair,
  importPublicKey,
  signXeddsa,
  verifyXeddsa,
  type DhKeyPair,
  type SigningKeyPair
} from '../crypto/keys.ts'
import { aesCtr, aesGcmDecrypt, equalBytes, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import {
  AdvDeviceIdentity,
  AdvSignedDeviceIdentity,
  AdvSignedDeviceIdentityHmac,
  decode,
  encode
} from '../proto/index.ts'

const ACCOUNT_SIGNATURE_PREFIX = Buffer.from([6, 0])
const DEVICE_SIGNATURE_PREFIX = Buffer.from([6, 1])

export interface ScannedQr {
  ref: string
  noiseKey: Buffer
  identityKey: Buffer
  advSecret: Buffer
}

/** Reads the text of a QR code, with or without the address that newer versions put before it. */
export function parseQr(text: string): ScannedQr {
  const [ref, ...keys] = text.slice(text.indexOf('#') + 1).split(',')
  const [noiseKey, identityKey, advSecret] = keys.map(key => Buffer.from(key, 'base64'))
  return { ref, noiseKey, identityKey, advSecret }
}

/** The proof, made by the phone, that a device belongs to its account. */
export function signDevice(
  phoneIdentity: SigningKeyPair,
  deviceIdentityKey: Buffer,
  advSecret: Buffer,
  keyIndex: number
): Buffer {
  const details = encode(AdvDeviceIdentity, {
    rawId: randomBytes(4).readUInt32BE(),
    timestamp: Math.floor(Date.now() / 1000),
    keyIndex
  })
  const signed = encode(AdvSignedDeviceIdentity, {
    details,
    accountSignatureKey: phoneIdentity.publicKey,
    accountSignature: signXeddsa(
      phoneIdentity,
      Buffer.concat([ACCOUNT_SIGNATURE_PREFIX, details, deviceIdentityKey])
    )
  })
  return encode(AdvSignedDeviceIdentityHmac, {
    details: signed,
    hmac: createHmac('sha256', advSecret).update(signed).digest()
  })
}

/** Checks the signature that a device returns to complete the pairing. */
export function isDeviceSignatureValid(
  answer: BinaryNode,
  phoneIdentityKey: Buffer,
  deviceIdentityKey: Buffer
): boolean {
  const content = bytesOf(findChild(findChild(answer, 'pair-device-sign'), 'device-identity'))
  if (!content) return false
  const { details, deviceSignature } = decode(AdvSignedDeviceIdentity, content)
  const covered = Buffer.concat([
    DEVICE_SIGNATURE_PREFIX,
    details!,
    deviceIdentityKey,
    phoneIdentityKey
  ])
  return verifyXeddsa(deviceIdentityKey, covered, deviceSignature!)
}

/** The part of the phone when somebody types a pairing code on it. */
export class CodeEntry {
  readonly ref = randomBytes(24)
  readonly jid: string
  private readonly ephemeral: DhKeyPair = generateDhKeyPair()
  private readonly wrappedCompanionKey: Buffer

  constructor(jid: string, hello: BinaryNode) {
    this.jid = jid
    this.wrappedCompanionKey = Buffer.from(
      bytesOf(findChild(hello, 'link_code_pairing_wrapped_companion_ephemeral_pub'))!
    )
  }

  /** What the phone sends to the device when `code` is typed. */
  answer(code: string, phoneIdentityKey: Buffer): BinaryNode {
    const salt = randomBytes(32)
    const iv = randomBytes(16)
    const wrapped = aesCtr(stretch(code, salt), iv, this.ephemeral.publicKey)
    return node('link_code_companion_reg', { stage: 'primary_hello' }, [
      node(
        'link_code_pairing_wrapped_primary_ephemeral_pub',
        {},
        Buffer.concat([salt, iv, wrapped])
      ),
      node('primary_identity_pub', {}, phoneIdentityKey),
      node('link_code_pairing_ref', {}, this.ref)
    ])
  }

  /** Opens the answer of the device and returns the secret that authenticates the proof. */
  finish(code: string, finish: BinaryNode, phoneIdentity: SigningKeyPair): Buffer {
    const bundle = bytesOf(findChild(finish, 'link_code_pairing_wrapped_key_bundle'))!
    const deviceIdentity = bytesOf(findChild(finish, 'companion_identity_public'))!
    const wrapped = this.wrappedCompanionKey
    const companionKey = aesCtr(
      stretch(code, wrapped.subarray(0, 32)),
      wrapped.subarray(32, 48),
      wrapped.subarray(48)
    )
    const shared = agree(this.ephemeral.handle, importPublicKey(companionKey))
    const opened = aesGcmDecrypt(
      hkdfSha256(shared, 32, 'link_code_pairing_key_bundle_encryption_key', bundle.subarray(0, 32)),
      bundle.subarray(32, 44),
      bundle.subarray(44)
    )
    const [identity, primary, random] = [0, 32, 64].map(start => opened.subarray(start, start + 32))
    if (!equalBytes(identity, deviceIdentity) || !equalBytes(primary, phoneIdentity.publicKey)) {
      throw new Error('The device sent the keys of somebody else')
    }
    return hkdfSha256(
      Buffer.concat([shared, agree(phoneIdentity.handle, importPublicKey(deviceIdentity)), random]),
      32,
      'adv_secret'
    )
  }
}

function stretch(code: string, salt: Uint8Array): Buffer {
  return pbkdf2Sync(code, salt, 2 << 16, 32, 'sha256')
}
