import {
  generateDhKeyPair,
  generateSigningKeyPair,
  importSigningKeyPair,
  restoreDhKeyPair,
  restoreSigningKeyPair,
  signXeddsa,
  type DhKeyPair,
  type SigningKeyPair
} from '../crypto/keys.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import { prefixKey } from '../signal/messages.ts'
import type { LocalIdentity } from '../signal/session.ts'

const FORMAT_VERSION = 1
const MAX_REGISTRATION_ID = 16_380

export interface SignedPreKey {
  id: number
  pair: DhKeyPair
  signature: Buffer
}

/** What the server and the phone hand over when a session is paired. */
export interface Account {
  /** This device by phone number, for example `5215550001:12@s.whatsapp.net`. */
  jid: string
  /** This device by its private identifier, for example `90071992547:12@lid`. */
  lid: string | undefined
  /** Proof that the phone authorised this device, for those who receive a first message from it. */
  deviceIdentity: Buffer
  name?: string
  platform?: string
  businessName?: string
}

export interface Credentials {
  noiseKey: DhKeyPair
  identity: LocalIdentity
  signedPreKey: SignedPreKey
  /** Authenticates the answer of the phone during pairing. */
  advSecret: Buffer
  nextPreKeyId: number
  /** Undefined until the session is paired. */
  account: Account | undefined
  /** Key of the server in the last connection. */
  serverKey?: Buffer
  /** The way to the data center of this account, in the words of the server. */
  route?: Buffer
}

interface StoredCredentials {
  version: number
  noiseKey: string
  registrationId: number
  /** Seed of the identity key, or the raw private key when it came from another library. */
  identitySeed?: string
  identityKey?: string
  signedPreKey: { id: number; privateKey: string; signature: string }
  advSecret: string
  nextPreKeyId: number
  account?: Omit<Account, 'deviceIdentity'> & { deviceIdentity: string }
  serverKey?: string
  route?: string
}

export function createCredentials(): Credentials {
  const key = generateSigningKeyPair()
  return {
    noiseKey: generateDhKeyPair(),
    identity: { registrationId: 1 + (randomBytes(2).readUInt16BE() % MAX_REGISTRATION_ID), key },
    signedPreKey: createSignedPreKey(key, 1),
    advSecret: randomBytes(32),
    nextPreKeyId: 1,
    account: undefined
  }
}

export function createSignedPreKey(identityKey: SigningKeyPair, id: number): SignedPreKey {
  const pair = generateDhKeyPair()
  return { id, pair, signature: signXeddsa(identityKey, prefixKey(pair.publicKey)) }
}

export function serializeCredentials(credentials: Credentials): Buffer {
  const { noiseKey, identity, signedPreKey, advSecret, nextPreKeyId } = credentials
  const { account, serverKey, route } = credentials
  const { seed, privateKey } = identity.key
  const stored: StoredCredentials = {
    version: FORMAT_VERSION,
    noiseKey: noiseKey.privateKey.toString('base64'),
    registrationId: identity.registrationId,
    ...(seed
      ? { identitySeed: seed.toString('base64') }
      : { identityKey: privateKey.toString('base64') }),
    signedPreKey: {
      id: signedPreKey.id,
      privateKey: signedPreKey.pair.privateKey.toString('base64'),
      signature: signedPreKey.signature.toString('base64')
    },
    advSecret: advSecret.toString('base64'),
    nextPreKeyId,
    account: account && {
      ...account,
      deviceIdentity: account.deviceIdentity.toString('base64')
    },
    serverKey: serverKey?.toString('base64'),
    route: route?.toString('base64')
  }
  return Buffer.from(JSON.stringify(stored))
}

export function restoreCredentials(bytes: Buffer): Credentials {
  const stored = JSON.parse(bytes.toString()) as StoredCredentials
  if (stored.version !== FORMAT_VERSION) {
    throw new ArgoticError('STORE_FAILED', 'The stored credentials have an unknown format')
  }
  const { signedPreKey, account, identitySeed, identityKey, serverKey, route } = stored
  const decode = (text: string) => Buffer.from(text, 'base64')
  return {
    noiseKey: restoreDhKeyPair(decode(stored.noiseKey)),
    identity: {
      registrationId: stored.registrationId,
      key: identitySeed
        ? restoreSigningKeyPair(decode(identitySeed))!
        : importSigningKeyPair(decode(identityKey!))
    },
    signedPreKey: {
      id: signedPreKey.id,
      pair: restoreDhKeyPair(decode(signedPreKey.privateKey)),
      signature: decode(signedPreKey.signature)
    },
    advSecret: decode(stored.advSecret),
    nextPreKeyId: stored.nextPreKeyId,
    account: account && { ...account, deviceIdentity: decode(account.deviceIdentity) },
    serverKey: serverKey === undefined ? undefined : decode(serverKey),
    route: route === undefined ? undefined : decode(route)
  }
}
