import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BinaryNode } from '../../src/binary/node.ts'
import { generateDhKeyPair } from '../../src/crypto/keys.ts'
import {
  DEFAULT_VERSION,
  fetchLatestVersion,
  loginPayload,
  type DeviceDescription
} from '../../src/session/login.ts'
import { Connection, WHATSAPP_CHAT_URL } from '../../src/transport/connection.ts'
import { createSession } from '../support/session.ts'

const skip = process.env.ARGOTIC_TEST_WHATSAPP
  ? false
  : 'set ARGOTIC_TEST_WHATSAPP=1 to talk to the real server'

const target = { url: WHATSAPP_CHAT_URL, timeoutMs: 20_000 }
const device = { name: 'Argotic', browser: 'chrome', fullHistory: false } as const

/** Nobody can have this number, so WhatsApp refuses the login, but only after the handshake. */
const NOBODY = {
  jid: '10000000000:1@s.whatsapp.net',
  lid: undefined,
  deviceIdentity: Buffer.alloc(0)
}

async function logInAsNobody(
  description: DeviceDescription,
  serverKey?: Buffer
): Promise<{ answer: BinaryNode; serverKey: Buffer }> {
  const { promise, resolve, reject } = Promise.withResolvers<BinaryNode>()
  const connection = await Connection.open(
    {
      ...target,
      staticKey: generateDhKeyPair(),
      serverKey,
      clientPayload: loginPayload(NOBODY, description)
    },
    { onNode: resolve, onDrain: () => undefined, onClose: reject }
  )
  connection.start()
  const answer = await promise
  connection.destroy()
  return { answer, serverKey: connection.serverKey }
}

test('WhatsApp offers a QR code to a new device', { skip }, async context => {
  const { session, qr } = createSession(
    context,
    { url: '', rootKey: Buffer.alloc(0) },
    {
      target,
      device: { ...device, version: DEFAULT_VERSION },
      findVersion: () => fetchLatestVersion()
    }
  )
  const opened = assert.rejects(session.start(), { code: 'CONNECTION_CLOSED' })
  const { text, validForMs } = await qr
  assert.match(text, /^https:\/\/wa\.me\/settings\/linked_devices#2@/)
  assert.equal(validForMs, 60_000)
  await session.stop()
  await opened
})

test('WhatsApp refuses an old version and accepts the one it serves', { skip }, async context => {
  let searches = 0
  const { session, qr } = createSession(
    context,
    { url: '', rootKey: Buffer.alloc(0) },
    {
      target,
      device: { ...device, version: [2, 2100, 5] },
      findVersion: () => {
        searches++
        return fetchLatestVersion()
      }
    }
  )
  const opened = assert.rejects(session.start(), { code: 'CONNECTION_CLOSED' })
  await qr
  assert.equal(searches, 1)
  await session.stop()
  await opened
})

test('WhatsApp resumes with who knows its key, and corrects who does not', { skip }, async () => {
  const description = { ...device, version: await fetchLatestVersion() }
  const first = await logInAsNobody(description)
  const second = await logInAsNobody(description, first.serverKey)
  const third = await logInAsNobody(description, generateDhKeyPair().publicKey)
  for (const { answer, serverKey } of [first, second, third]) {
    assert.equal(answer.tag, 'failure')
    assert.equal(answer.attrs.reason, '401')
    assert.deepEqual(serverKey, first.serverKey)
  }
})
