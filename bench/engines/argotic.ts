import { loadArgotic } from '../libraries.ts'
import { GROUP, type Device, type Engine } from './engine.ts'

export async function loadArgoticEngine(): Promise<Engine> {
  const [{ encodeNode }, { decodeNode }, { Message, decode, encode }, createDevice] =
    await Promise.all([
      loadArgotic('binary/encoder.js'),
      loadArgotic('binary/decoder.js'),
      loadArgotic('proto/index.js'),
      loadSignal()
    ])
  return {
    encodeNode,
    decodeNode,
    encodeMessage: message => encode(Message, message),
    decodeMessage: bytes => decode(Message, bytes),
    createDevice: () => Promise.resolve(createDevice())
  }
}

async function loadSignal(): Promise<() => Device> {
  const [{ memoryStore }, { SessionStore }, { KeyRing }, { OutgoingSenderKey }, credentials] =
    await Promise.all([
      loadArgotic('index.js'),
      loadArgotic('store/session-store.js'),
      loadArgotic('signal/keyring.js'),
      loadArgotic('signal/sender-key.js'),
      loadArgotic('session/credentials.js')
    ])

  return () => {
    const { identity, signedPreKey } = credentials.createCredentials()
    const fail = (error: unknown) => {
      throw error
    }
    const storage = new SessionStore(memoryStore(), 'device', { onError: fail })
    const keyRing = new KeyRing(storage, {
      identity: () => identity,
      signedPreKey: () => signedPreKey,
      onIdentityChange: () => undefined
    })
    const stored = <Result>(result: Result): Result => {
      storage.journal.flush()
      return result
    }
    return {
      bundle: {
        registrationId: identity.registrationId,
        identityKey: identity.key.publicKey,
        signedPreKey: {
          id: signedPreKey.id,
          publicKey: signedPreKey.pair.publicKey,
          signature: signedPreKey.signature
        }
      },
      start(person, { registrationId, identityKey, signedPreKey: { id, publicKey, signature } }) {
        const bundle = {
          registrationId,
          identityKey: Buffer.from(identityKey),
          signedPreKey: {
            id,
            publicKey: Buffer.from(publicKey),
            signature: Buffer.from(signature)
          }
        }
        return stored(keyRing.start(`${person}@lid`, bundle))
      },
      encrypt: (person, plaintext) => stored(keyRing.encrypt(`${person}@lid`, plaintext)),
      decrypt: (person, { type, body }) =>
        stored(keyRing.decrypt(`${person}@lid`, type, body as Buffer)),
      encryptForGroup(_self, plaintext) {
        const key = keyRing.groupKeys.get(GROUP) ?? OutgoingSenderKey.create()
        const share = key.distribution()
        const body = key.encrypt(plaintext)
        keyRing.groupKeys.set(GROUP, key)
        return stored({ body, share })
      },
      acceptGroupKey: (person, share) =>
        stored(keyRing.acceptSenderKey(GROUP, `${person}@lid`, share as Buffer)),
      decryptFromGroup: (person, body) =>
        stored(keyRing.decryptGroup(GROUP, `${person}@lid`, body as Buffer))
    }
  }
}
