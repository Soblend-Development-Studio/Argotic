import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deviceOf,
  parseJid,
  serverOf,
  toJid,
  toUserJid,
  userOf,
  withDevice
} from '../../src/binary/jid.ts'

test('parseJid splits user, device and server', () => {
  assert.deepEqual(parseJid('521555:12@s.whatsapp.net'), {
    user: '521555',
    device: 12,
    server: 's.whatsapp.net'
  })
  assert.deepEqual(parseJid('@s.whatsapp.net'), { user: '', device: 0, server: 's.whatsapp.net' })
  assert.equal(parseJid('someone@example.com'), undefined)
  assert.equal(parseJid('521555:abc@s.whatsapp.net'), undefined)
  assert.equal(parseJid('hello'), undefined)
})

test('accessors read parts without a full parse', () => {
  assert.equal(userOf('521555:12@s.whatsapp.net'), '521555')
  assert.equal(userOf('521555@lid'), '521555')
  assert.equal(deviceOf('521555:12@s.whatsapp.net'), 12)
  assert.equal(deviceOf('521555@s.whatsapp.net'), 0)
  assert.equal(serverOf('521555:12@lid'), 'lid')
  assert.equal(toUserJid('521555:12@lid'), '521555@lid')
  assert.equal(toUserJid('521555@lid'), '521555@lid')
  assert.equal(withDevice('521555@lid', 3), '521555:3@lid')
  assert.equal(withDevice('521555@lid', 0), '521555@lid')
})

test('toJid accepts what applications usually have', () => {
  assert.equal(toJid('+52 1 55-1234-5678'), '5215512345678@s.whatsapp.net')
  assert.equal(toJid('(54) 911.2345678'), '549112345678@s.whatsapp.net')
  assert.equal(toJid('521555@c.us'), '521555@s.whatsapp.net')
  assert.equal(toJid('120363041234567890@g.us'), '120363041234567890@g.us')
  for (const input of ['', 'hola', '12', '@s.whatsapp.net', 'a@example.com']) {
    assert.throws(() => toJid(input), { code: 'INVALID_ARGUMENT' }, input)
  }
})
