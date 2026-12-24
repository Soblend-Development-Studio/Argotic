import { memoryKeys, silent } from '../clients/baileys.ts'
import { GROUP, type Device, type Engine } from './engine.ts'

export async function loadBaileysEngine(): Promise<Engine> {
  const { encodeBinaryNode, decodeBinaryNode, proto } = await import('baileys')
  return {
    encodeNode: encodeBinaryNode,
    decodeNode: decodeBinaryNode,
    encodeMessage: message => proto.Message.encode(message).finish(),
    decodeMessage: bytes => proto.Message.decode(bytes),
    createDevice
  }
}

/** The same repository that its socket creates, over the same kind of store. */
async function createDevice(): Promise<Device> {
  const { DEFAULT_CONNECTION_CONFIG, addTransactionCapability, initAuthCreds } =
    await import('baileys')
  const { makeSignalRepository, transactionOpts } = DEFAULT_CONNECTION_CONFIG
  const creds = initAuthCreds()
  const keys = addTransactionCapability(memoryKeys(), silent, transactionOpts)
  const repository = makeSignalRepository({ creds, keys }, silent)
  const jidOf = (person: string) => `${person}@lid`
  const { registrationId, signedIdentityKey, signedPreKey } = creds
  return {
    bundle: {
      registrationId,
      identityKey: signedIdentityKey.public,
      signedPreKey: {
        id: signedPreKey.keyId,
        publicKey: signedPreKey.keyPair.public,
        signature: signedPreKey.signature
      }
    },
    start: (person, { signedPreKey: { id: keyId, publicKey, signature }, ...bundle }) =>
      repository.injectE2ESession({
        jid: jidOf(person),
        session: {
          registrationId: bundle.registrationId,
          identityKey: prefixed(bundle.identityKey),
          signedPreKey: { keyId, publicKey: prefixed(publicKey), signature }
        }
      }),
    async encrypt(person, data) {
      const { type, ciphertext } = await repository.encryptMessage({ jid: jidOf(person), data })
      return { type, body: ciphertext }
    },
    decrypt: (person, { type, body }) =>
      repository.decryptMessage({ jid: jidOf(person), type, ciphertext: body }),
    async encryptForGroup(self, data) {
      const { ciphertext, senderKeyDistributionMessage } = await repository.encryptGroupMessage({
        group: GROUP,
        data,
        meId: jidOf(self)
      })
      return { body: ciphertext, share: senderKeyDistributionMessage }
    },
    acceptGroupKey: (person, share) =>
      repository.processSenderKeyDistributionMessage({
        item: { groupId: GROUP, axolotlSenderKeyDistributionMessage: share },
        authorJid: jidOf(person)
      }),
    decryptFromGroup: (person, msg) =>
      repository.decryptGroupMessage({ group: GROUP, authorJid: jidOf(person), msg })
  }
}

/** Baileys wants the public keys with the byte that says of which type they are. */
function prefixed(key: Uint8Array): Buffer {
  return Buffer.concat([Buffer.of(5), key])
}
