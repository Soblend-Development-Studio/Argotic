import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  generateDhKeyPair,
  generateSigningKeyPair,
  restoreDhKeyPair,
  restoreSigningKeyPair,
  signXeddsa,
  type DhKeyPair
} from '../../src/crypto/keys.ts'
import { parsePreKeyMessage, prefixKey } from '../../src/signal/messages.ts'
import {
  SignalSession,
  type EncryptedMessage,
  type LocalIdentity,
  type PreKeyBundle
} from '../../src/signal/session.ts'

interface RecordedMessage {
  type: 'msg' | 'pkmsg'
  body: string
  plaintext: string
}

interface Recording {
  receiver: {
    identitySeed: string
    registrationId: number
    signedPreKey: { privateKey: string }
    preKey: { privateKey: string }
  }
  sender: { identityKey: string; registrationId: number }
  first: RecordedMessage[]
  sessionAfterReply: string
  later: RecordedMessage[]
}

const hex = (text: string) => Buffer.from(text, 'hex')

/** One device with its keys and, once there is one, its session with the other side. */
class Device {
  readonly identity: LocalIdentity
  readonly signedPreKey: DhKeyPair
  readonly preKey: DhKeyPair
  session: SignalSession | undefined

  constructor(
    identity: LocalIdentity = { registrationId: 1234, key: generateSigningKeyPair() },
    signedPreKey = generateDhKeyPair(),
    preKey = generateDhKeyPair()
  ) {
    this.identity = identity
    this.signedPreKey = signedPreKey
    this.preKey = preKey
  }

  bundle(): PreKeyBundle {
    const { publicKey } = this.signedPreKey
    return {
      registrationId: this.identity.registrationId,
      identityKey: this.identity.key.publicKey,
      signedPreKey: {
        id: 1,
        publicKey,
        signature: signXeddsa(this.identity.key, prefixKey(publicKey))
      },
      preKey: { id: 2, publicKey: this.preKey.publicKey }
    }
  }

  start(bundle: PreKeyBundle): void {
    this.session = SignalSession.initiate(this.identity, bundle)
  }

  write(text: string): EncryptedMessage {
    return this.session!.encrypt(this.identity, Buffer.from(text))
  }

  read({ type, body }: EncryptedMessage): string {
    if (type === 'msg') return this.session!.decrypt(this.identity, body).toString()
    const message = parsePreKeyMessage(body)
    if (this.session?.startedBy(message.baseKey)) {
      return this.session.decrypt(this.identity, message.message).toString()
    }
    const { session, plaintext } = SignalSession.accept(
      this.identity,
      message,
      this.signedPreKey,
      message.preKeyId === undefined ? undefined : this.preKey,
      this.session
    )
    this.session = session
    return plaintext.toString()
  }

  /** Forgets everything that is not stored, like a restart. */
  reload(): void {
    this.session = SignalSession.restore(Buffer.from(this.session!.serialized))
  }
}

function pair(): { alice: Device; bob: Device } {
  const alice = new Device()
  const bob = new Device()
  alice.start(bob.bundle())
  return { alice, bob }
}

test('reads a conversation recorded from libsignal', () => {
  const recording = JSON.parse(
    readFileSync(new URL('../fixtures/signal.json', import.meta.url), 'utf8')
  ) as Recording
  const { receiver, sender, first, later, sessionAfterReply } = recording
  const device = new Device(
    {
      registrationId: receiver.registrationId,
      key: restoreSigningKeyPair(hex(receiver.identitySeed))!
    },
    restoreDhKeyPair(hex(receiver.signedPreKey.privateKey)),
    restoreDhKeyPair(hex(receiver.preKey.privateKey))
  )
  for (const { type, body, plaintext } of first) {
    assert.equal(device.read({ type, body: hex(body) }), plaintext)
  }
  assert.equal(device.session!.remoteIdentity.toString('hex'), sender.identityKey)
  assert.equal(device.session!.remoteRegistrationId, sender.registrationId)

  device.session = SignalSession.restore(hex(sessionAfterReply))
  for (const { type, body, plaintext } of [later[2], later[0], later[1]]) {
    assert.equal(device.read({ type, body: hex(body) }), plaintext)
  }
})

test('keeps prekeys in the messages until the other side answers', () => {
  const { alice, bob } = pair()
  const opening = [alice.write('one'), alice.write('two')]
  assert.deepEqual(
    opening.map(({ type }) => type),
    ['pkmsg', 'pkmsg']
  )
  assert.equal(bob.read(opening[1]), 'two')
  assert.equal(bob.read(opening[0]), 'one')
  const answer = bob.write('three')
  assert.equal(answer.type, 'msg')
  assert.equal(alice.read(answer), 'three')
  assert.equal(alice.write('four').type, 'msg')
})

test('survives a long conversation with restarts, bursts and disorder', () => {
  const { alice, bob } = pair()
  bob.read(alice.write('hello'))
  for (let turn = 0; turn < 40; turn++) {
    const [writer, reader] = turn % 2 === 0 ? [bob, alice] : [alice, bob]
    const burst = Array.from({ length: 5 }, (_, index) => ({
      text: `${turn}.${index}`,
      message: writer.write(`${turn}.${index}`)
    }))
    if (turn % 3 === 0) reader.reload()
    if (turn % 4 === 0) burst.reverse()
    for (const { text, message } of burst) assert.equal(reader.read(message), text)
    if (turn % 5 === 0) writer.reload()
  }
})

test('rejects a replay', () => {
  const { alice, bob } = pair()
  const message = alice.write('once')
  bob.read(message)
  assert.throws(() => bob.read(message), { code: 'DECRYPT_FAILED', reason: 'duplicate' })
})

test('an altered message changes nothing', () => {
  const { alice, bob } = pair()
  bob.read(alice.write('hello'))
  alice.read(bob.write('hi'))
  const message = alice.write('intact')
  const before = Buffer.from(bob.session!.serialized)
  for (const position of [0, 5, 40, message.body.length - 20, message.body.length - 1]) {
    const altered = Buffer.from(message.body)
    altered[position] ^= 0x10
    assert.throws(() => bob.read({ type: 'msg', body: altered }), { code: 'DECRYPT_FAILED' })
    assert.deepEqual(bob.session!.serialized, before)
  }
  assert.equal(bob.read(message), 'intact')
})

test('reports truncated and empty messages as malformed', () => {
  const { alice, bob } = pair()
  bob.read(alice.write('hello'))
  alice.read(bob.write('hi'))
  const { body } = alice.write('short')
  for (const size of [0, 1, 8, 12, 30]) {
    assert.throws(() => bob.read({ type: 'msg', body: body.subarray(0, size) }), {
      code: 'DECRYPT_FAILED',
      reason: 'malformed'
    })
  }
})

test('rejects a message too far ahead without touching the session', () => {
  const { alice, bob } = pair()
  bob.read(alice.write('hello'))
  let last = alice.write('')
  for (let count = 0; count < 2001; count++) last = alice.write('')
  assert.throws(() => bob.read(last), { reason: 'too-far-ahead' })
})

test('two devices that start at the same time end up understanding each other', () => {
  const alice = new Device()
  const bob = new Device()
  alice.start(bob.bundle())
  bob.start(alice.bundle())
  const fromAlice = alice.write('from alice')
  const fromBob = bob.write('from bob')
  assert.equal(bob.read(fromAlice), 'from alice')
  assert.equal(alice.read(fromBob), 'from bob')
  for (let turn = 0; turn < 6; turn++) {
    assert.equal(bob.read(alice.write(`a${turn}`)), `a${turn}`)
    assert.equal(alice.read(bob.write(`b${turn}`)), `b${turn}`)
  }
})

test('still reads messages of a session that was replaced', () => {
  const { alice, bob } = pair()
  bob.read(alice.write('hello'))
  alice.read(bob.write('hi'))
  const late = alice.write('sent before the change')
  alice.start(bob.bundle())
  assert.equal(bob.read(alice.write('new session')), 'new session')
  assert.equal(bob.read(late), 'sent before the change')
  assert.equal(bob.read(alice.write('again')), 'again')
})

test('works without a one-time prekey', () => {
  const alice = new Device()
  const bob = new Device()
  alice.start({ ...bob.bundle(), preKey: undefined })
  const message = alice.write('hello')
  assert.equal(parsePreKeyMessage(message.body).preKeyId, undefined)
  assert.equal(bob.read(message), 'hello')
})

test('refuses a bundle that the identity key did not sign', () => {
  const bundle = new Device().bundle()
  bundle.signedPreKey.signature[3] ^= 1
  assert.throws(() => new Device().start(bundle), { code: 'SEND_FAILED' })
})

test('refuses public keys of low order', () => {
  const { alice, bob } = pair()
  const { body } = alice.write('hello')
  const message = parsePreKeyMessage(body)
  message.baseKey.fill(0)
  assert.throws(() => bob.read({ type: 'pkmsg', body }), { reason: 'malformed' })
  assert.equal(bob.session, undefined)
})

test('refuses a stored session of another format', () => {
  assert.throws(() => SignalSession.restore(Buffer.from([9, 1])), { code: 'STORE_FAILED' })
})
