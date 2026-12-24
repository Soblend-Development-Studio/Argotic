import { nameOf } from '../app-state/keys.ts'
import { importSigningKeyPair, restoreDhKeyPair } from '../crypto/keys.ts'
import { ArgoticError } from '../errors.ts'
import { AdvSignedDeviceIdentity, encode, type proto } from '../proto/index.ts'
import { serializeCredentials, type Account, type Credentials } from '../session/credentials.ts'
import type { MaybePromise, Store, StoreWrite } from '../store/store.ts'

const KEY_SIZE = 32
/** Some stores of Baileys open a file for each key. */
const KEYS_AT_ONCE = 500

type Nullable<T> = { [Field in keyof T]?: T[Field] | null }

interface PrivateKey {
  private: Uint8Array
}

/** What is needed from the `state` that every store of Baileys gives, whichever it is. */
export interface BaileysState {
  creds: {
    noiseKey: PrivateKey
    signedIdentityKey: PrivateKey
    signedPreKey: { keyPair: PrivateKey; keyId: number; signature: Uint8Array }
    registrationId: number
    advSecretKey: string
    nextPreKeyId: number
    me?: { id: string } & Nullable<{ lid: string; name: string }>
    account?: Nullable<proto.ADVSignedDeviceIdentity>
    myAppStateKeyId?: string
    platform?: string
  }
  keys: {
    get(
      type: 'pre-key' | 'app-state-sync-key',
      ids: string[]
    ): MaybePromise<Record<string, unknown>>
  }
}

export interface ImportOptions {
  store: Store
  /** Name for the session in the store. By default `main`. */
  session?: string
}

/**
 * Copies a session that was linked with Baileys, so nobody has to scan a code again. Baileys must
 * not use it any more: WhatsApp disconnects a device that connects twice.
 *
 * Conversations are not copied, because each side starts them again by itself. The first message
 * of each contact may arrive a moment later than usual, while its device sends it again.
 */
export async function importBaileysSession(
  state: BaileysState,
  { store, session = 'main' }: ImportOptions
): Promise<void> {
  const [existing] = await store.get(session, 'account', ['self'])
  if (existing) {
    throw new ArgoticError('INVALID_ARGUMENT', `The store already has a session "${session}"`)
  }
  await store.commit(session, [
    { collection: 'account', id: 'self', value: serializeCredentials(readCredentials(state)) },
    ...(await readStateKey(state)),
    ...(await readPreKeys(state))
  ])
}

function readCredentials({ creds }: BaileysState): Credentials {
  const { signedPreKey } = creds
  return {
    noiseKey: restoreDhKeyPair(privateKeyOf(creds.noiseKey)),
    identity: {
      registrationId: creds.registrationId,
      key: importSigningKeyPair(privateKeyOf(creds.signedIdentityKey))
    },
    signedPreKey: {
      id: signedPreKey.keyId,
      pair: restoreDhKeyPair(privateKeyOf(signedPreKey.keyPair)),
      signature: Buffer.from(signedPreKey.signature)
    },
    advSecret: Buffer.from(creds.advSecretKey, 'base64'),
    nextPreKeyId: creds.nextPreKeyId,
    account: readAccount(creds)
  }
}

function readAccount({ me, account, platform }: BaileysState['creds']): Account {
  if (!me || !account?.details) {
    throw new ArgoticError('NOT_PAIRED', 'The session of Baileys is not linked to an account')
  }
  const { details, accountSignature, accountSignatureKey, deviceSignature } = account
  return {
    jid: me.id,
    lid: me.lid ?? undefined,
    deviceIdentity: encode(AdvSignedDeviceIdentity, {
      details,
      accountSignature: accountSignature ?? undefined,
      accountSignatureKey: accountSignatureKey ?? undefined,
      deviceSignature: deviceSignature ?? undefined
    }),
    name: me.name ?? undefined,
    platform
  }
}

/** Only the newest key of the settings can be found. The phone sends the others if they are needed. */
async function readStateKey({ creds, keys }: BaileysState): Promise<StoreWrite[]> {
  const id = creds.myAppStateKeyId
  if (!id) return []
  const found = await keys.get('app-state-sync-key', [id])
  const { keyData } = (found[id] ?? {}) as Nullable<proto.Message.AppStateSyncKeyData>
  if (!keyData) return []
  const name = nameOf(Buffer.from(id, 'base64'))
  return [{ collection: 'app-state-key', id: name, value: Buffer.from(keyData) }]
}

/** The one-time keys that the server still has to hand over to somebody. */
async function readPreKeys({ creds, keys }: BaileysState): Promise<StoreWrite[]> {
  const writes: StoreWrite[] = []
  const end = creds.nextPreKeyId
  for (let start = 1; start < end; start += KEYS_AT_ONCE) {
    const length = Math.min(KEYS_AT_ONCE, end - start)
    const ids = Array.from({ length }, (_, index) => String(start + index))
    for (const [id, pair] of Object.entries(await keys.get('pre-key', ids))) {
      if (!pair) continue
      writes.push({ collection: 'prekey', id, value: privateKeyOf(pair as PrivateKey) })
    }
  }
  return writes
}

function privateKeyOf(pair: PrivateKey): Buffer {
  const key: unknown = pair.private
  if (!(key instanceof Uint8Array) || key.length !== KEY_SIZE) {
    throw new ArgoticError(
      'INVALID_ARGUMENT',
      'The session of Baileys has unreadable keys. Read it with one of its own stores'
    )
  }
  return Buffer.from(key)
}
