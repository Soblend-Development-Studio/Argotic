import { setImmediate as nextTurn } from 'node:timers/promises'
import { uint24, uint32 } from '../bytes.ts'
import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { generateDhKeyPair } from '../crypto/keys.ts'
import { randomBytes } from '../crypto/primitives.ts'
import type { KeyRing } from '../signal/keyring.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { Journal } from '../store/journal.ts'
import type { Credentials } from './credentials.ts'
import type { Ask } from './usync.ts'

export const FIRST_PREKEYS = 812
export const MIN_PREKEYS = 5
export const MORE_PREKEYS = 50

const MAX_PREKEY_ID = 0xffffff
/** Keys that are handed over directly use the last ids in turns, so they never pile up. */
const DIRECT_PREKEYS = 256
const FIRST_DIRECT_ID = MAX_PREKEY_ID - DIRECT_PREKEYS + 1
/** Generating a key takes about 45 µs. This many fit between two turns of the event loop. */
const KEYS_PER_TURN = 64
const KEY_TYPE = Buffer.from([5])

let directCount = randomBytes(1)[0]

export interface PreKeyHost {
  readonly credentials: Credentials
  readonly keyRing: KeyRing
  readonly journal: Journal
  readonly ask: Ask
  saveCredentials(): void
}

/**
 * Leaves one-time keys on the server for those who write to us for the first time. The next free id
 * only moves forward once the server accepts them, so a failed upload is repeated with the same ids.
 */
export async function uploadPreKeys(
  host: PreKeyHost,
  count: number,
  ask: Ask = host.ask
): Promise<void> {
  const { credentials, keyRing, journal } = host
  const { identity } = credentials
  let id = credentials.nextPreKeyId
  const keys: BinaryNode[] = []
  while (keys.length < count) {
    const pair = generateDhKeyPair()
    keyRing.preKeys.write(String(id), pair)
    keys.push(keyNode('key', { id, publicKey: pair.publicKey }))
    id = (id % (FIRST_DIRECT_ID - 1)) + 1
    if (keys.length % KEYS_PER_TURN === 0) await nextTurn()
  }
  await journal.settled()
  await ask({
    xmlns: 'encrypt',
    type: 'set',
    content: [
      node('registration', {}, uint32(identity.registrationId)),
      ...keyNodes(publishedKeys(credentials)),
      node('list', {}, keys)
    ]
  })
  credentials.nextPreKeyId = id
  host.saveCredentials()
}

/** Our keys, with a one-time key made for whoever receives them. */
export function issueBundle(credentials: Credentials, keyRing: KeyRing): PreKeyBundle {
  const id = FIRST_DIRECT_ID + (directCount++ % DIRECT_PREKEYS)
  const pair = generateDhKeyPair()
  keyRing.preKeys.set(String(id), pair)
  return { ...publishedKeys(credentials), preKey: { id, publicKey: pair.publicKey } }
}

/** How many of our one-time keys are left on the server. */
export async function countPreKeys(ask: Ask): Promise<number> {
  const response = await ask({ xmlns: 'encrypt', type: 'get', content: [node('count')] })
  return Number(findChild(response, 'count')?.attrs.value ?? 0)
}

/** Keys to start a session with each device. Devices the server knows nothing about are missing. */
export async function fetchBundles(
  ask: Ask,
  devices: readonly string[]
): Promise<Map<string, PreKeyBundle>> {
  const response = await ask({
    xmlns: 'encrypt',
    type: 'get',
    content: [
      node(
        'key',
        {},
        devices.map(jid => node('user', { jid, reason: 'identity' }))
      )
    ]
  })
  const bundles = new Map<string, PreKeyBundle>()
  for (const user of childrenOf(findChild(response, 'list'))) {
    const bundle = parseBundle(user)
    if (user.attrs.jid && bundle) bundles.set(user.attrs.jid, bundle)
  }
  return bundles
}

/** The keys of a device as they travel. The registration id goes apart. */
export function keyNodes({ identityKey, signedPreKey, preKey }: PreKeyBundle): BinaryNode[] {
  const nodes = [
    node('type', {}, KEY_TYPE),
    node('identity', {}, identityKey),
    keyNode('skey', signedPreKey, [node('signature', {}, signedPreKey.signature)])
  ]
  if (preKey) nodes.push(keyNode('key', preKey))
  return nodes
}

/** Reads the keys of a device, or returns undefined if any of them is missing or malformed. */
export function parseBundle(parent: BinaryNode): PreKeyBundle | undefined {
  const keys = findChild(parent, 'keys') ?? parent
  const registration = bytesOf(findChild(parent, 'registration'))
  const identityKey = bytesOf(findChild(keys, 'identity'))
  const signed = findChild(keys, 'skey')
  const signedPreKey = parseKey(signed)
  const signature = bytesOf(findChild(signed, 'signature'))
  if (registration?.length !== 4 || identityKey?.length !== 32) return undefined
  if (!signedPreKey || signature?.length !== 64) return undefined
  return {
    registrationId: registration.readUInt32BE(),
    identityKey,
    signedPreKey: { ...signedPreKey, signature },
    preKey: parseKey(findChild(keys, 'key'))
  }
}

function publishedKeys({ identity, signedPreKey }: Credentials): PreKeyBundle {
  const { id, pair, signature } = signedPreKey
  return {
    registrationId: identity.registrationId,
    identityKey: identity.key.publicKey,
    signedPreKey: { id, publicKey: pair.publicKey, signature }
  }
}

function keyNode(
  tag: string,
  { id, publicKey }: { id: number; publicKey: Uint8Array },
  extra: BinaryNode[] = []
): BinaryNode {
  return node(tag, {}, [node('id', {}, uint24(id)), node('value', {}, publicKey), ...extra])
}

function parseKey(target: BinaryNode | undefined): { id: number; publicKey: Buffer } | undefined {
  const id = bytesOf(findChild(target, 'id'))
  const publicKey = bytesOf(findChild(target, 'value'))
  if (id?.length !== 3 || publicKey?.length !== 32) return undefined
  return { id: id.readUIntBE(0, 3), publicKey }
}
