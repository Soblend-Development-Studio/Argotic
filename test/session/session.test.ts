import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SERVER_JID } from '../../src/binary/jid.ts'
import { node } from '../../src/binary/node.ts'
import { generateDhKeyPair } from '../../src/crypto/keys.ts'
import { ArgoticError, BannedError } from '../../src/errors.ts'
import { HandshakeMessage, encode } from '../../src/proto/index.ts'
import type { Credentials } from '../../src/session/credentials.ts'
import { DEFAULT_VERSION } from '../../src/session/login.ts'
import type { Session } from '../../src/session/session.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { ServerHandshake, createServerIdentity } from '../../src/testing/noise.ts'
import { Connection } from '../../src/transport/connection.ts'
import { startNodeServer } from '../support/server.ts'
import { createSession, pairSession, startServer, until } from '../support/session.ts'

test('links a device with a QR code and leaves its keys on the server', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const pairing = createSession(context, server)
  const session = await pairSession(pairing, phone)

  assert.deepEqual(pairing.log.slice(0, 4), ['connecting', 'qr', 'paired', 'open'])
  assert.match((await pairing.qr).text, /^https:\/\/wa\.me\/settings\/linked_devices#2@/)
  assert.equal((await pairing.qr).validForMs, 60_000)
  assert.equal(session.account.jid, '5215550001:1@s.whatsapp.net')
  assert.equal(session.account.lid, phone.lid.replace('@', ':1@'))
  assert.equal(phone.devices.get(1)!.preKeys.length, 812)
  assert.deepEqual(pairing.errors, [])
})

test('links a device with a code typed on the phone', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const { session, errors } = createSession(context, server)
  const code = await session.requestPairingCode(phone.jid, 'ABCD1234')
  assert.equal(code, 'ABCD-1234')
  const opened = session.start()
  await phone.enterCode(code)
  await opened
  assert.equal(session.account.jid, '5215550001:1@s.whatsapp.net')
  assert.deepEqual(errors, [])
  await assert.rejects(session.requestPairingCode(phone.jid), { code: 'PAIRING_FAILED' })
})

test('a pairing code typed wrong does not link anything', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const { session } = createSession(context, server)
  await session.requestPairingCode(phone.jid, 'ABCD1234')
  await assert.rejects(session.requestPairingCode(phone.jid, 'O0'), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(phone.enterCode('ABCD-1235'))
  assert.equal(phone.devices.size, 0)
})

test('ends when nobody scans any of the QR codes', async context => {
  const { setTimeout: realTimeout } = globalThis
  const server = await startServer(context)
  let codes = 0
  const first = Promise.withResolvers<void>()
  const { session } = createSession(
    context,
    server,
    {},
    {
      onQr: () => {
        codes++
        first.resolve()
      }
    }
  )
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const failure = assert.rejects(session.start(), { code: 'PAIRING_FAILED' })
  await first.promise
  for (let elapsed = 0; elapsed < 160_000; elapsed += 10_000) {
    context.mock.timers.tick(10_000)
    // Lets the server answer to the pings.
    await new Promise(resolve => realTimeout(resolve, 5))
  }
  await failure
  assert.equal(codes, 6)
})

test('continues with the stored credentials in another process', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const store = memoryStore()
  const first = await pairSession(createSession(context, server, { store }), phone)
  const { jid } = first.account
  await first.stop()

  const second = createSession(context, server, { store })
  await second.session.start()
  assert.equal(second.session.account.jid, jid)
  assert.ok(!second.log.includes('qr'))
  assert.equal(phone.devices.get(1)!.preKeys.length, 812, 'does not upload keys again')
})

test('introduces itself to the server only once, even if the process starts again', async context => {
  const server = await startServer(context)
  const { mock: introductions } = context.mock.method(ServerHandshake.prototype, 'finish')
  const store = memoryStore()
  const first = await pairSession(
    createSession(context, server, { store }),
    server.phone('5215550001')
  )
  assert.equal(introductions.callCount(), 1)
  await first.stop()
  await createSession(context, server, { store }).session.start()
  assert.equal(introductions.callCount(), 1)
})

test('introduces itself again if the server does not want to resume', async context => {
  const server = await startServer(context)
  const returning = createSession(context, server)
  const session = await pairSession(returning, server.phone('5215550001'))
  const { respond } = ServerHandshake.prototype
  const nonsense = { ephemeral: generateDhKeyPair().publicKey, payload: Buffer.alloc(40) }
  context.mock.method(
    ServerHandshake.prototype,
    'respond',
    function (this: ServerHandshake, message: Buffer) {
      const answer = respond.call(this, message)
      if (!answer.login) return answer
      return { response: encode(HandshakeMessage, { serverHello: nonsense }) }
    }
  )
  server.disconnectAll()
  await until(() => !session.isOpen)
  await session.start()
  const reasons = returning.states.map(state => 'reason' in state && state.reason?.code)
  assert.deepEqual(reasons.filter(Boolean), ['CONNECTION_CLOSED', 'HANDSHAKE_FAILED'])
})

test('comes back by the route that the server gave, also in another process', async context => {
  const server = await startServer(context)
  const routes = watchRoutes(context)
  const store = memoryStore()
  const session = await pairSession(
    createSession(context, server, { store }),
    server.phone('5215550001')
  )
  assert.deepEqual(routes, [undefined, undefined], 'one to link and another to log in')
  await until(() => session.isOpen && storesRoute(session))
  server.disconnectAll()
  await until(() => !session.isOpen)
  await session.start()
  await session.stop()
  await createSession(context, server, { store }).session.start()
  assert.equal(routes.length, 4)
  assert.match(routes[2]!, /^[0-9a-f]{12}$/)
  assert.equal(routes[3], routes[2])
})

test('does without the route when it stops working, and tries it again later', async context => {
  const server = await startServer(context)
  const session = await pairSession(createSession(context, server), server.phone('5215550001'))
  await until(() => storesRoute(session))
  const routes = watchRoutes(context, route => route !== undefined)
  server.disconnectAll()
  await until(() => !session.isOpen)
  await session.start()
  assert.equal(routes.length, 2)
  assert.notEqual(routes[0], undefined)
  assert.equal(routes[1], undefined)
  server.disconnectAll()
  await until(() => !session.isOpen)
  await session.start()
  assert.notEqual(routes[2], undefined)
})

test('comes back after losing the connection', async context => {
  const server = await startServer(context)
  const lost = createSession(context, server)
  const session = await pairSession(lost, server.phone('5215550001'))
  const query = session.query({ xmlns: 'unanswered', type: 'set' })
  server.disconnectAll()
  await assert.rejects(query, { code: 'CONNECTION_CLOSED' })
  assert.equal(session.isOpen, false)
  await session.start()
  assert.equal(session.isOpen, true)
  const [retry] = lost.states.filter(state => state.status === 'reconnecting')
  assert.equal(retry.attempt, 1)
  assert.equal(retry.reason?.code, 'CONNECTION_CLOSED')
})

test('waits for the connection to ask something, but not for ever', async context => {
  const server = await startServer(context)
  const session = await pairSession(createSession(context, server), server.phone('5215550001'))
  server.disconnectAll()
  await until(() => !session.isOpen)
  const answer = await session.query({ xmlns: 'blocklist', type: 'get' })
  assert.equal(answer.attrs.type, 'result')

  await server.stop()
  await until(() => !session.isOpen)
  const late = session.query({ xmlns: 'blocklist', type: 'get', timeoutMs: 10 })
  await assert.rejects(late, { code: 'CONNECTION_CLOSED' })
})

test('asks again what was left without an answer, unless it was a change', async context => {
  const server = await startServer(context)
  const session = await pairSession(createSession(context, server), server.phone('5215550001'))
  const reading = session.query({ xmlns: 'blocklist', type: 'get' })
  const changing = session.query({ xmlns: 'blocklist', type: 'set' })
  server.disconnectAll()
  await assert.rejects(changing, { code: 'CONNECTION_CLOSED' })
  assert.equal((await reading).attrs.type, 'result')

  const unfinished = session.query({ xmlns: 'blocklist', type: 'get' })
  server.disconnectAll()
  const stopped = assert.rejects(unfinished, { code: 'CONNECTION_CLOSED' })
  await session.stop()
  await stopped
})

test('gives up after the configured number of attempts', async context => {
  const { session, states } = createSession(
    context,
    { url: 'ws://127.0.0.1:1', rootKey: Buffer.alloc(32) },
    { reconnect: { attempts: 2, minDelayMs: 1, maxDelayMs: 2 } }
  )
  await assert.rejects(session.start(), { code: 'CONNECTION_FAILED' })
  assert.deepEqual(
    states.map(({ status }) => status),
    ['connecting', 'reconnecting', 'reconnecting', 'closed']
  )
})

test('stopping rejects who was waiting and allows starting again', async context => {
  const server = await startServer(context)
  const { session, states } = createSession(context, server)
  const opened = session.start()
  const failure = assert.rejects(opened, { code: 'CONNECTION_CLOSED' })
  await session.stop()
  await failure
  assert.deepEqual(states.at(-1), { status: 'closed', reason: undefined })
  await assert.rejects(session.query({ xmlns: 'w:p', type: 'get' }), { code: 'CONNECTION_CLOSED' })
  assert.throws(() => session.account, { code: 'NOT_PAIRED' })
})

test('forgets everything when the phone unlinks the device', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const store = memoryStore()
  const unlinked = createSession(context, server, { store })
  await pairSession(unlinked, phone)
  phone.unlinkDevices()
  await until(() => unlinked.states.at(-1)?.status === 'closed')
  const last = unlinked.states.at(-1)
  assert.ok(last?.status === 'closed' && last.reason?.code === 'LOGGED_OUT')
  assert.deepEqual(store.sessions(), [])
  assert.equal(unlinked.session.isPaired, false)
})

test('logout unlinks the device', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const store = memoryStore()
  const session = await pairSession(createSession(context, server, { store }), phone)
  await session.logout()
  assert.equal(phone.devices.size, 0)
  assert.deepEqual(store.sessions(), [])
})

test('uploads more keys when the server is running out of them', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const session = await pairSession(createSession(context, server), phone)
  const device = phone.devices.get(1)!

  device.preKeys.length = 4
  server.disconnectAll()
  await until(() => device.preKeys.length === 54)
  const ids = device.preKeys.map(({ id }) => id)
  assert.equal(new Set(ids).size, 54)
  assert.equal(Math.max(...ids), 862)

  // While an upload is in progress, being told that there are few keys left is no news.
  await until(() => session.credentials.nextPreKeyId === 863)
  const low = [node('count', { value: '1' })]
  device.deliver(server.notification('encrypt', SERVER_JID, low))
  await until(() => device.preKeys.length === 104 && device.unacknowledged.size === 0)
})

test('stops when another connection takes its place', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const store = memoryStore()
  const first = createSession(context, server, { store })
  await pairSession(first, phone)
  const second = createSession(context, server, { store })
  await second.session.start()
  await until(() => first.states.at(-1)?.status === 'closed')
  const last = first.states.at(-1)
  assert.ok(last?.status === 'closed' && last.reason?.code === 'SESSION_REPLACED')
  assert.equal(second.session.isOpen, true)
})

const refusals = [
  { attrs: { reason: '403' }, code: 'BANNED', deletes: false },
  { attrs: { reason: '406' }, code: 'BANNED', deletes: false },
  { attrs: { reason: '409' }, code: 'CONNECTION_FAILED', deletes: false },
  { attrs: { reason: '401' }, code: 'LOGGED_OUT', deletes: true }
]
for (const { attrs, code } of refusals) {
  test(`a login refused with ${attrs.reason} ends with ${code}`, async context => {
    const identity = createServerIdentity()
    const url = await startNodeServer(context, identity, {
      onLogin: connection => connection.send(node('failure', attrs))
    })
    const { session } = createSession(context, { url, rootKey: identity.rootKey })
    await assert.rejects(session.start(), { code })
  })
}

test('a temporary ban says when it ends', async context => {
  const identity = createServerIdentity()
  const url = await startNodeServer(context, identity, {
    onLogin: connection =>
      connection.send(node('failure', { reason: '402', code: '104', expire: '3600' }))
  })
  const { session } = createSession(context, { url, rootKey: identity.rootKey })
  const error = await session.start().then(
    () => undefined,
    (reason: unknown) => reason
  )
  assert.ok(error instanceof BannedError)
  assert.equal(error.message, 'Temporary ban: the same message to too many people')
  const left = error.expiresAt!.getTime() - Date.now()
  assert.ok(left > 3_590_000 && left <= 3_600_000)
})

test('updates its version when the server asks for it', async context => {
  const identity = createServerIdentity()
  const versions: (number | undefined)[] = []
  const url = await startNodeServer(context, identity, {
    onLogin: connection => {
      versions.push(connection.clientPayload.userAgent?.appVersion?.tertiary)
      connection.send(node('failure', { reason: '405' }))
    }
  })
  const { session } = createSession(
    context,
    { url, rootKey: identity.rootKey },
    { findVersion: () => Promise.resolve([2, 3000, 42]) }
  )
  await assert.rejects(session.start(), { code: 'CLIENT_OUTDATED' })
  assert.deepEqual(versions, [DEFAULT_VERSION[2], 42])
})

/** The route that each connection brings. The ones that `isBroken` accepts are cut. */
function watchRoutes(
  context: TestContext,
  isBroken: (route: Buffer | undefined) => boolean = () => false
): (string | undefined)[] {
  const routes: (string | undefined)[] = []
  const { open } = Connection
  context.mock.method(Connection, 'open', (...args: Parameters<typeof open>) => {
    const [{ route }] = args
    routes.push(route?.toString('hex'))
    if (!isBroken(route)) return open.apply(Connection, args)
    return Promise.reject(new ArgoticError('CONNECTION_FAILED', 'The route is broken'))
  })
  return routes
}

function storesRoute(session: Session): boolean {
  const { credentials } = session as unknown as { credentials: Credentials }
  return credentials.route !== undefined
}
