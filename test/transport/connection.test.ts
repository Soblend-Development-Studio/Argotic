import assert from 'node:assert/strict'
import { test } from 'node:test'
import { childrenOf, node, type BinaryNode } from '../../src/binary/node.ts'
import { generateDhKeyPair } from '../../src/crypto/keys.ts'
import { ClientPayload, encode } from '../../src/proto/index.ts'
import type { ServerConnection } from '../../src/testing/connection.ts'
import { createServerIdentity } from '../../src/testing/noise.ts'
import {
  Connection,
  type ConnectionHandler,
  type ConnectionOptions
} from '../../src/transport/connection.ts'
import { listen } from '../support/network.ts'
import { startNodeServer } from '../support/server.ts'

const identity = createServerIdentity()

function options(url: string, overrides: Partial<ConnectionOptions> = {}): ConnectionOptions {
  return {
    url,
    timeoutMs: 5000,
    rootKey: identity.rootKey,
    staticKey: generateDhKeyPair(),
    clientPayload: encode(ClientPayload, { username: 5215550001, device: 3 }),
    ...overrides
  }
}

const silent: ConnectionHandler = {
  onNode: () => undefined,
  onDrain: () => undefined,
  onClose: () => undefined
}

async function connect(
  settings: ConnectionOptions,
  handler: Partial<ConnectionHandler>
): Promise<Connection> {
  const connection = await Connection.open(settings, { ...silent, ...handler })
  connection.start()
  return connection
}

test('completes the handshake and exchanges nodes both ways', async context => {
  const login = Promise.withResolvers<ServerConnection>()
  const url = await startNodeServer(context, identity, {
    onLogin: login.resolve,
    onNode: (connection, received) => connection.send(node('echo', received.attrs, [received]))
  })
  const settings = options(url)
  const echoed = Promise.withResolvers<BinaryNode>()
  const connection = await connect(settings, { onNode: echoed.resolve })
  context.after(() => connection.destroy())

  const server = await login.promise
  assert.deepEqual(server.clientKey, settings.staticKey.publicKey)
  assert.deepEqual(server.clientPayload, { username: 5215550001, device: 3 })

  const sent = node('iq', { id: '1.2', type: 'get' }, [node('ping', {}, Buffer.alloc(100_000, 7))])
  connection.send(sent)
  const reply = await echoed.promise
  assert.equal(reply.tag, 'echo')
  assert.deepEqual(childrenOf(reply)[0], sent)
})

test('a server that is already known gets everything in the first message', async context => {
  const logins: ServerConnection[] = []
  const url = await startNodeServer(context, identity, {
    onLogin: connection => {
      logins.push(connection)
      connection.send(node('success'))
    },
    onNode: (connection, received) => connection.send(received)
  })
  const settings = options(url, { serverKey: identity.staticKey.publicKey })
  const answers: string[] = []
  const answered = Promise.withResolvers<void>()
  const connection = await connect(settings, {
    onNode: ({ tag }) => {
      answers.push(tag)
      if (answers.length === 2) answered.resolve()
    }
  })
  context.after(() => connection.destroy())
  assert.deepEqual(connection.serverKey, identity.staticKey.publicKey)
  assert.equal(logins.length, 1)
  assert.deepEqual(logins[0].clientKey, settings.staticKey.publicKey)
  assert.deepEqual(logins[0].clientPayload, { username: 5215550001, device: 3 })
  connection.send(node('echo'))
  await answered.promise
  assert.deepEqual(answers, ['success', 'echo'])
})

test('goes on with the new key when the server has changed it', async context => {
  const login = Promise.withResolvers<ServerConnection>()
  const url = await startNodeServer(context, identity, {
    onLogin: login.resolve,
    onNode: (connection, received) => connection.send(received)
  })
  const settings = options(url, { serverKey: createServerIdentity().staticKey.publicKey })
  const echoed = Promise.withResolvers<BinaryNode>()
  const connection = await connect(settings, { onNode: echoed.resolve })
  context.after(() => connection.destroy())
  assert.deepEqual(connection.serverKey, identity.staticKey.publicKey)
  assert.deepEqual((await login.promise).clientKey, settings.staticKey.publicKey)
  connection.send(node('echo'))
  assert.equal((await echoed.promise).tag, 'echo')
})

test('the server hangs up on a new device that does not introduce itself', async context => {
  const url = await startNodeServer(context, identity, {})
  const settings = options(url, {
    serverKey: identity.staticKey.publicKey,
    clientPayload: encode(ClientPayload, { passive: false })
  })
  await assert.rejects(Connection.open(settings, silent), { code: 'CONNECTION_FAILED' })
})

test('delivers nodes that share a message before draining once', async context => {
  const url = await startNodeServer(context, identity, {
    onLogin: connection =>
      connection.sendTogether(Array.from({ length: 20 }, (_, id) => node('n', { id: `${id}` })))
  })
  const log: string[] = []
  const drained = Promise.withResolvers<void>()
  const connection = await connect(options(url), {
    onNode: received => log.push(received.attrs.id!),
    onDrain: () => {
      log.push('drain')
      drained.resolve()
    }
  })
  context.after(() => connection.destroy())
  await drained.promise
  assert.deepEqual(log, [...Array.from({ length: 20 }, (_, id) => `${id}`), 'drain'])
})

test('keeps what arrives until it is started', async context => {
  const url = await startNodeServer(context, identity, {
    onLogin: connection => {
      connection.send(node('n', { id: '1' }))
      connection.send(node('n', { id: '2' }))
    }
  })
  const log: string[] = []
  const settings = options(url, { serverKey: identity.staticKey.publicKey })
  const connection = await Connection.open(settings, {
    ...silent,
    onNode: received => log.push(received.attrs.id!),
    onDrain: () => log.push('drain')
  })
  context.after(() => connection.destroy())
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(log, [])
  connection.start()
  assert.deepEqual(log, ['1', '2', 'drain'])
})

test('stops reading while paused', async context => {
  const url = await startNodeServer(context, identity, {
    onNode: (connection, received) => connection.send(received)
  })
  const received: string[] = []
  const connection = await connect(options(url), {
    onNode: echo => received.push(echo.attrs.id!)
  })
  context.after(() => connection.destroy())
  connection.pause()
  connection.send(node('iq', { id: 'a' }))
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(received, [])
  connection.resume()
  while (received.length === 0) await new Promise(resolve => setTimeout(resolve, 2))
  assert.deepEqual(received, ['a'])
})

test('reports the close and refuses to send afterwards', async context => {
  const url = await startNodeServer(context, identity, {
    onNode: connection => connection.close()
  })
  const closed = Promise.withResolvers<Error | undefined>()
  const connection = await connect(options(url), { onClose: closed.resolve })
  connection.send(node('bye'))
  assert.equal(await closed.promise, undefined)
  assert.throws(() => connection.send(node('late')), { code: 'CONNECTION_CLOSED' })
})

test('rejects a server whose certificate has another root', async context => {
  const url = await startNodeServer(context, createServerIdentity(), {})
  await assert.rejects(Connection.open(options(url), silent), {
    code: 'HANDSHAKE_FAILED',
    message: 'The server certificate has an invalid signature'
  })
})

test('rejects an expired certificate', async context => {
  const expired = createServerIdentity({ notBefore: 1, notAfter: 2 })
  const url = await startNodeServer(context, expired, {})
  await assert.rejects(Connection.open(options(url, { rootKey: expired.rootKey }), silent), {
    code: 'HANDSHAKE_FAILED',
    message: /clock of this machine/
  })
})

test('rejects a certificate issued for another server key', async context => {
  const other = createServerIdentity()
  const url = await startNodeServer(
    context,
    { ...identity, certificate: other.certificate, rootKey: other.rootKey },
    {}
  )
  await assert.rejects(Connection.open(options(url, { rootKey: other.rootKey }), silent), {
    code: 'HANDSHAKE_FAILED',
    message: 'The server certificate is for another key'
  })
})

test('times out when the server never answers', async context => {
  const { port } = await listen(context, () => undefined)
  await assert.rejects(
    Connection.open(options(`ws://127.0.0.1:${port}`, { timeoutMs: 50 }), silent),
    { code: 'CONNECTION_TIMEOUT' }
  )
})

test('stops connecting when the caller gives up', async context => {
  const { port } = await listen(context, () => undefined)
  const reason = new Error('changed my mind')
  const controller = new AbortController()
  const attempt = Connection.open(
    options(`ws://127.0.0.1:${port}`, { signal: controller.signal }),
    silent
  )
  controller.abort(reason)
  await assert.rejects(attempt, reason)
})
