import { restoreDhKeyPair, type DhKeyPair } from '../crypto/keys.ts'
import { ArgoticError, DecryptError } from '../errors.ts'
import type { Records } from '../store/records.ts'
import type { SessionStore } from '../store/session-store.ts'
import { parsePreKeyMessage, parseSenderKeyDistribution } from './messages.ts'
import { IncomingSenderKey, OutgoingSenderKey } from './sender-key.ts'
import {
  SignalSession,
  type EncryptedMessage,
  type LocalIdentity,
  type PreKeyBundle
} from './session.ts'

const MAX_SESSIONS = 1024
const MAX_SENDER_KEYS = 512
const MAX_GROUP_KEYS = 256
const MAX_PREKEYS = 64

export interface DecryptOptions {
  /** False when the sender says that it will not keep the session that it has started. */
  keepSession?: boolean
  /** WhatsApp is starting to use sessions of their own for statuses. */
  scope?: 'status' | undefined
}

export interface KeyRingHost {
  identity(): LocalIdentity
  signedPreKey(): { id: number; pair: DhKeyPair }
  /** A device has a new identity key, normally because WhatsApp was reinstalled. */
  onIdentityChange(address: string): void
}

/**
 * The Signal state of an account. Records have to be loaded before using them, so every operation
 * runs from beginning to end in one turn of the event loop and needs no locks.
 */
export class KeyRing {
  readonly sessions: Records<SignalSession>
  readonly preKeys: Records<DhKeyPair>
  readonly groupKeys: Records<OutgoingSenderKey>
  /** Devices that already have our key for each group. */
  readonly groupKeyHolders: Records<Set<string>>
  private readonly senderKeys: Records<IncomingSenderKey>
  private readonly host: KeyRingHost

  constructor(storage: SessionStore, host: KeyRingHost) {
    this.host = host
    this.sessions = storage.records('signal-session', MAX_SESSIONS, {
      restore: bytes => SignalSession.restore(bytes),
      serialize: session => session.serialized
    })
    this.preKeys = storage.records('prekey', MAX_PREKEYS, {
      restore: restoreDhKeyPair,
      serialize: pair => pair.privateKey
    })
    this.senderKeys = storage.records('sender-key', MAX_SENDER_KEYS, {
      restore: bytes => IncomingSenderKey.restore(bytes),
      serialize: key => key.serialized
    })
    this.groupKeys = storage.records('group-key', MAX_GROUP_KEYS, {
      restore: bytes => OutgoingSenderKey.restore(bytes),
      serialize: key => key.serialize()
    })
    this.groupKeyHolders = storage.records('group-key-holders', MAX_GROUP_KEYS, {
      restore: bytes => new Set(bytes.toString().split('\n')),
      serialize: holders => Buffer.from([...holders].join('\n'))
    })
  }

  loadSenderKeys(ids: readonly string[]): Promise<void> | undefined {
    return this.senderKeys.load(ids)
  }

  start(address: string, bundle: PreKeyBundle): void {
    const previous = this.sessions.get(address)
    if (previous && !previous.remoteIdentity.equals(bundle.identityKey)) {
      this.host.onIdentityChange(address)
    }
    this.sessions.set(address, SignalSession.initiate(this.host.identity(), bundle))
  }

  encrypt(address: string, plaintext: Uint8Array): EncryptedMessage {
    const session = this.sessions.get(address)
    if (!session) throw new ArgoticError('SEND_FAILED', `There is no session with ${address}`)
    const message = session.encrypt(this.host.identity(), plaintext)
    this.sessions.set(address, session)
    return message
  }

  decrypt(
    address: string,
    type: 'msg' | 'pkmsg',
    body: Buffer,
    options: DecryptOptions = {}
  ): Buffer {
    if (type === 'pkmsg') return this.decryptFirst(address, body, options)
    const id = sessionId(address, options.scope)
    const session = this.sessions.get(id)
    if (!session) throw new DecryptError('no-session', `There is no session with ${address}`)
    const plaintext = session.decrypt(this.host.identity(), body)
    this.sessions.set(id, session)
    return plaintext
  }

  decryptGroup(group: string, sender: string, body: Buffer): Buffer {
    const id = senderKeyId(group, sender)
    const key = this.senderKeys.get(id)
    if (!key) throw new DecryptError('no-sender-key', `${sender} did not share its group key`)
    const plaintext = key.decrypt(body)
    this.senderKeys.set(id, key)
    return plaintext
  }

  /** Stores the key that a participant will use in a group. */
  acceptSenderKey(group: string, sender: string, body: Buffer): void {
    const id = senderKeyId(group, sender)
    const distribution = parseSenderKeyDistribution(body)
    const key = this.senderKeys.get(id)
    key?.add(distribution)
    this.senderKeys.set(id, key ?? IncomingSenderKey.create(distribution))
  }

  private decryptFirst(
    address: string,
    body: Buffer,
    { keepSession = true, scope }: DecryptOptions
  ): Buffer {
    const id = sessionId(address, scope)
    const previous = this.sessions.get(id)
    const message = parsePreKeyMessage(body)
    const identity = this.host.identity()
    const signedPreKey = this.host.signedPreKey()
    if (previous?.startedBy(message.baseKey)) {
      const plaintext = previous.decrypt(identity, message.message)
      this.sessions.set(id, previous)
      return plaintext
    }
    const preKeyId = message.preKeyId?.toString()
    const preKey = preKeyId === undefined ? undefined : this.preKeys.get(preKeyId)
    if (message.signedPreKeyId !== signedPreKey.id || (preKeyId !== undefined && !preKey)) {
      throw new DecryptError('no-prekey', 'The message uses a prekey that is not available')
    }
    const { session, plaintext } = SignalSession.accept(
      identity,
      message,
      signedPreKey.pair,
      preKey,
      previous
    )
    if (previous && !previous.remoteIdentity.equals(message.identityKey)) {
      this.host.onIdentityChange(address)
    }
    if (preKeyId !== undefined) this.preKeys.delete(preKeyId)
    if (keepSession) this.sessions.set(id, session)
    return plaintext
  }
}

/** Record that keeps the session with a device. */
export function sessionId(address: string, scope: DecryptOptions['scope']): string {
  return scope ? `${address}/${scope}` : address
}

/** Record that keeps the key of a participant. */
export function senderKeyId(group: string, sender: string): string {
  return `${group}/${sender}`
}
