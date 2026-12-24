import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  memoryStore,
  SessionManager,
  type Client,
  type SessionManagerOptions
} from '../../src/index.ts'
import type { MockServer } from '../../src/testing/index.ts'
import { linkClient, next } from '../support/client.ts'
import { startServer, until } from '../support/session.ts'

function createManager(
  context: TestContext,
  server: MockServer,
  options: Partial<SessionManagerOptions> = {}
): SessionManager {
  const manager = new SessionManager({
    store: memoryStore(),
    server,
    reconnect: { minDelayMs: 1, maxDelayMs: 10 },
    ...options
  })
  context.after(() => manager.closeAll())
  return manager
}

test('keeps each account apart in the same store', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550009')
  const received: string[] = []
  const manager = createManager(context, server, {
    setup: client => client.on('message', ({ text }) => received.push(`${client.name}: ${text}`))
  })
  const shops = ['norte', 'sur'].map((name, index) => {
    const phone = server.phone(`521555000${index + 1}`)
    return { name, phone, client: manager.open(name) }
  })
  await Promise.all(shops.map(({ client, phone }) => linkClient(client, phone)))
  assert.equal(manager.size, 2)
  assert.equal(manager.open('norte'), shops[0].client)
  assert.equal(manager.get('oeste'), undefined)
  assert.deepEqual(
    [...manager].map(({ account }) => account?.phone),
    ['5215550001', '5215550002']
  )

  for (const { name, phone } of shops) await ana.send(phone, `hola ${name}`)
  await until(() => received.length === 2)
  assert.deepEqual(received.sort(), ['norte: hola norte', 'sur: hola sur'])
  await Promise.all(shops.map(({ client }) => client.send(ana.jid, client.name)))
  const answers = [await ana.next('message'), await ana.next('message')]
  assert.deepEqual(
    answers.map(({ sender, text }) => `${text} ${sender.jid}`).sort(),
    shops.map(({ name, phone }) => `${name} ${phone.jid}`)
  )
})

test('connects every session that it finds in the store', async context => {
  const server = await startServer(context)
  const store = memoryStore()
  const names = ['uno', 'dos', 'tres']
  const first = createManager(context, server, { store })
  const phones = names.map((_, index) => server.phone(`521555000${index + 1}`))
  await Promise.all(names.map((name, index) => linkClient(first.open(name), phones[index])))
  await first.closeAll()
  assert.equal(first.size, 0)

  const order: string[] = []
  const prepared: Client[] = []
  const second = createManager(context, server, {
    store,
    concurrency: 1,
    setup: client => {
      prepared.push(client)
      client.on('connection', ({ status }) => order.push(`${client.name} ${status}`))
    }
  })
  await second.start()
  assert.deepEqual(prepared, [...second])
  assert.deepEqual(prepared.map(({ name }) => name).sort(), ['dos', 'tres', 'uno'])
  assert.deepEqual(
    order,
    prepared.flatMap(({ name }) => [`${name} connecting`, `${name} open`]),
    'one at a time'
  )
})

test('a session that was unlinked does not stop the rest', async context => {
  const server = await startServer(context)
  const store = memoryStore()
  const first = createManager(context, server, { store })
  const [lost, kept] = [server.phone('5215550001'), server.phone('5215550002')]
  await linkClient(first.open('lost'), lost)
  await linkClient(first.open('kept'), kept)
  await first.closeAll()
  lost.unlinkDevices()

  const second = createManager(context, server, { store })
  await second.start()
  const { connection } = second.get('lost')!
  assert.equal(connection.status, 'closed')
  assert.equal(connection.status === 'closed' && connection.reason?.code, 'LOGGED_OUT')
  assert.equal(second.get('kept')!.connection.status, 'open')
  assert.deepEqual(await store.sessions(), ['kept'])
})

test('a closed session can be opened again', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const manager = createManager(context, server)
  const client = await linkClient(manager.open('main'), phone)
  await manager.close('main')
  assert.equal(client.connection.status, 'closed')
  assert.equal(manager.get('main'), undefined)

  await ana.send(phone, 'hola')
  const again = manager.open('main')
  assert.notEqual(again, client)
  const received = next(again, 'message')
  await again.connect()
  assert.equal((await received).text, 'hola')
})

test('does not accept a concurrency that would never connect anything', () => {
  assert.throws(() => new SessionManager({ store: memoryStore(), concurrency: 0 }), {
    code: 'INVALID_ARGUMENT'
  })
})
