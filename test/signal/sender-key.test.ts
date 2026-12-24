import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseSenderKeyDistribution } from '../../src/signal/messages.ts'
import { IncomingSenderKey, OutgoingSenderKey } from '../../src/signal/sender-key.ts'

interface Recording {
  group: { distribution: string; messages: { plaintext: string; body: string }[] }
}

const hex = (text: string) => Buffer.from(text, 'hex')

function receiverOf(sender: OutgoingSenderKey): IncomingSenderKey {
  return IncomingSenderKey.create(parseSenderKeyDistribution(sender.distribution()))
}

test('reads group messages recorded from libsignal', () => {
  const { group } = JSON.parse(
    readFileSync(new URL('../fixtures/signal.json', import.meta.url), 'utf8')
  ) as Recording
  const receiver = IncomingSenderKey.create(parseSenderKeyDistribution(hex(group.distribution)))
  for (const { plaintext, body } of group.messages) {
    assert.equal(receiver.decrypt(hex(body)).toString(), plaintext)
  }
})

test('delivers messages out of order and across restarts', () => {
  let sender = OutgoingSenderKey.create()
  let receiver = receiverOf(sender)
  const messages = Array.from({ length: 8 }, (_, index) => {
    sender = OutgoingSenderKey.restore(sender.serialize())
    return sender.encrypt(Buffer.from(`message ${index}`))
  })
  for (const index of [7, 0, 3, 1, 2, 6, 5, 4]) {
    assert.equal(receiver.decrypt(messages[index]).toString(), `message ${index}`)
    assert.throws(() => receiver.decrypt(messages[index]), { reason: 'duplicate' })
    receiver = IncomingSenderKey.restore(Buffer.from(receiver.serialized))
  }
})

test('a member who joins later cannot read what came before', () => {
  const sender = OutgoingSenderKey.create()
  const before = sender.encrypt(Buffer.from('before'))
  const receiver = receiverOf(sender)
  assert.throws(() => receiver.decrypt(before), { reason: 'duplicate' })
  assert.equal(receiver.decrypt(sender.encrypt(Buffer.from('after'))).toString(), 'after')
})

test('accepts a new key and still reads messages of the previous one', () => {
  const first = OutgoingSenderKey.create()
  const second = OutgoingSenderKey.create()
  const receiver = receiverOf(first)
  const late = first.encrypt(Buffer.from('late'))
  receiver.add(parseSenderKeyDistribution(second.distribution()))
  assert.equal(receiver.decrypt(second.encrypt(Buffer.from('new'))).toString(), 'new')
  assert.equal(receiver.decrypt(late).toString(), 'late')
})

test('receiving a known key again does not rewind it', () => {
  const sender = OutgoingSenderKey.create()
  const distribution = parseSenderKeyDistribution(sender.distribution())
  const receiver = IncomingSenderKey.create(distribution)
  const message = sender.encrypt(Buffer.from('once'))
  receiver.decrypt(message)
  receiver.add(distribution)
  assert.throws(() => receiver.decrypt(message), { reason: 'duplicate' })
})

test('forgets the oldest keys', () => {
  const oldest = OutgoingSenderKey.create()
  const receiver = receiverOf(oldest)
  for (let count = 0; count < 5; count++) {
    receiver.add(parseSenderKeyDistribution(OutgoingSenderKey.create().distribution()))
  }
  assert.throws(() => receiver.decrypt(oldest.encrypt(Buffer.from('old'))), {
    reason: 'no-sender-key'
  })
})

test('rejects a message whose signature does not match', () => {
  const sender = OutgoingSenderKey.create()
  const receiver = receiverOf(sender)
  const message = sender.encrypt(Buffer.from('signed'))
  const altered = Buffer.from(message)
  altered[altered.length - 70] ^= 1
  assert.throws(() => receiver.decrypt(altered), { reason: 'bad-mac' })
  assert.equal(receiver.decrypt(message).toString(), 'signed')
})
