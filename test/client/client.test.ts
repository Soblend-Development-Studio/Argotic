import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { Client, memoryStore, type ConnectionState, type Message } from '../../src/index.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { jpeg } from '../support/files.ts'
import { startServer, until } from '../support/session.ts'

test('is linked, talks and continues after a restart', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001', { name: 'Tienda' }), server.phone('5215550002')]
  const store = memoryStore()
  const client = createClient(context, server, { store })
  const states: ConnectionState['status'][] = []
  client.on('connection', ({ status }) => states.push(status))
  assert.equal(client.account, undefined)
  const paired = next(client, 'paired')
  await linkClient(client, phone)
  assert.equal((await paired).jid, phone.jid)
  assert.equal(client.connection.status, 'open')
  assert.deepEqual(states, ['connecting', 'open'])

  const received = next(client, 'message')
  await ana.send(phone, 'hola')
  await (await received).reply('buenas')
  const answer = await ana.next('message')
  assert.equal(answer.text, 'buenas')
  assert.equal(answer.quoted?.text, 'hola')
  assert.equal((await client.send('5215550002', 'otra cosa')).chat, ana.jid)
  await client.close()
  assert.deepEqual(client.connection, { status: 'closed', reason: undefined })

  await ana.send(phone, 'mientras no estabas')
  const again = createClient(context, server, { store })
  const late = next(again, 'message')
  await again.connect()
  assert.equal(again.account?.phone, '5215550001')
  assert.equal(again.account?.lid, phone.lid)
  assert.equal((await late).text, 'mientras no estabas')
})

test('is linked with a code', async context => {
  const server = await startServer(context)
  const client = createClient(context, server)
  const code = await client.requestPairingCode('+52 1 555 0001', 'ARGT1234')
  assert.equal(code, 'ARGT-1234')
  const opened = client.connect()
  await server.phone('5215550001').enterCode(code)
  await opened
  assert.equal(client.account?.phone, '5215550001')
})

test('a listener that fails is an error event, and does not stop the rest', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server), phone)
  const errors: Error[] = []
  const texts: (string | undefined)[] = []
  client.on('error', error => errors.push(error))
  client.on('message', () => {
    throw new Error('sync')
  })
  client.on('message', () => Promise.reject(new Error('async')))
  client.on('message', ({ text }) => texts.push(text))
  await ana.send(phone, 'uno')
  await ana.send(phone, 'dos')
  await until(() => errors.length === 4)
  assert.deepEqual(texts, ['uno', 'dos'])
  assert.deepEqual(errors.map(({ message }) => message).sort(), ['async', 'async', 'sync', 'sync'])
  assert.equal(client.connection.status, 'open')
})

test('without a listener for the errors, they are warnings', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server, { session: 'ventas' }), phone)
  client.on('message', () => {
    throw new Error('nobody handles it')
  })
  const warned = once(process, 'warning') as Promise<[Error]>
  await ana.send(phone, 'hola')
  const [warning] = await warned
  assert.equal(warning.name, 'ArgoticWarning')
  assert.match(warning.message, /"ventas".*nobody handles it/)
})

test('sends once it is back what was sent without a connection', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server), phone)
  await client.send(ana.jid, 'antes')
  server.disconnectAll()
  const sent = ['uno', 'dos', 'tres'].map(text => client.send(ana.jid, text))
  assert.equal((await Promise.all(sent)).length, 3)
  const texts: Message[] = []
  while (texts.length < 4) texts.push(await ana.next('message'))
  assert.deepEqual(
    texts.map(({ text }) => text),
    ['antes', 'uno', 'dos', 'tres']
  )
})

test('sends to somebody new even if the connection is lost in the meantime', async context => {
  const server = await startServer(context)
  const [phone, ana, luis] = ['5215550001', '5215550002', '5215550003'].map(number =>
    server.phone(number)
  )
  const client = await linkClient(createClient(context, server), phone)
  const sending = [
    client.send(ana.jid, 'hola'),
    client.send(luis.jid, { image: jpeg(640, 480), caption: 'mira' })
  ]
  server.disconnectAll()
  await Promise.all(sending)
  assert.equal((await ana.next('message')).text, 'hola')
  assert.equal((await luis.next('message')).text, 'mira')
})

test('returns what it sends before anybody can answer it', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server), phone)
  ana.on('message', message => void ana.react(message, '👍'))
  const sent = new Set<string>()
  const known: boolean[] = []
  client.on('reaction', ({ target }) => known.push(sent.has(target.id)))
  for (let count = 0; count < 20; count++) sent.add((await client.send(ana.number, 'hola')).id)
  await until(() => known.length === sent.size)
  assert.ok(known.every(Boolean))
})

test('does not send anything unless it is connected', async context => {
  const server = await startServer(context)
  const client = createClient(context, server)
  await assert.rejects(client.send('5215550002', 'hola'), { code: 'CONNECTION_CLOSED' })
  const opened = client.connect()
  const failed = [
    assert.rejects(opened, { code: 'CONNECTION_CLOSED' }),
    assert.rejects(client.send('5215550002', 'hola'), { code: 'CONNECTION_CLOSED' })
  ]
  await next(client, 'qr')
  await client.close()
  await Promise.all(failed)
})

test('hands over the history at the pace of the application', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const people = ['5215550002', '5215550003', '5215550004'].map(number => server.phone(number))
  for (const person of people) {
    await person.send(phone, `soy ${person.number}`)
    await phone.next('message')
  }
  const client = createClient(context, server, { history: 'recent' })
  let current = 0
  const chats: string[] = []
  client.on('history', async ({ chat, messages }) => {
    assert.equal(++current, 1, 'one chat at a time')
    await new Promise(resolve => setTimeout(resolve, 5))
    chats.push(`${chat} ${messages[0].text}`)
    current--
  })
  await linkClient(client, phone)
  await until(() => chats.length === 3)
  assert.deepEqual(
    chats.sort(),
    people.map(({ jid, number }) => `${jid} soy ${number}`)
  )
})

test('closing in the middle of the history leaves the rest for the next time', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  for (const number of ['5215550002', '5215550003']) {
    await server.phone(number).send(phone, 'hola')
    await phone.next('message')
  }
  const store = memoryStore()
  const client = createClient(context, server, { store, history: 'recent' })
  const work = Promise.withResolvers<void>()
  const chats: string[] = []
  client.on('history', ({ chat }) => {
    chats.push(chat)
    return work.promise
  })
  await linkClient(client, phone)
  await until(() => chats.length === 1)
  await client.close()

  const commit = context.mock.method(store, 'commit')
  work.resolve()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(chats.length, 1)
  assert.equal(commit.mock.callCount(), 0)

  await client.connect()
  await until(() => chats.length === 3)
})

test('appears online on every connection, if it is told to', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const nextState = async () => (await ana.next('presence')).state
  await ana.presence.subscribe(phone.jid)
  assert.equal(await nextState(), 'offline')
  const client = await linkClient(createClient(context, server, { online: true }), phone)
  assert.equal(await nextState(), 'online')
  server.disconnectAll()
  assert.equal(await nextState(), 'offline')
  assert.equal(await nextState(), 'online')
  client.presence.setOnline(false)
  assert.equal(await nextState(), 'offline')
})

test('says who it is without showing its keys', async context => {
  const server = await startServer(context)
  const client = await linkClient(createClient(context, server), server.phone('5215550001'))
  const summary = { name: 'main', status: 'open', account: '5215550001@s.whatsapp.net' }
  assert.equal(inspect(client, { depth: 20 }), `Client ${inspect(summary)}`)
  assert.deepEqual(JSON.parse(JSON.stringify(client)), summary)
})

test('asks the server for things that have no method', async context => {
  const server = await startServer(context)
  const client = await linkClient(createClient(context, server), server.phone('5215550001'))
  const answer = await client.query({ xmlns: 'blocklist', type: 'get' })
  assert.equal(answer.attrs.type, 'result')
  await assert.rejects(client.groups.get('123@g.us'), { code: 'QUERY_FAILED', status: 404 })
})

test('logging out deletes everything, and it can be linked again', async context => {
  const server = await startServer(context)
  const store = memoryStore()
  const client = await linkClient(createClient(context, server, { store }), server.phone('1555001'))
  assert.deepEqual(await store.sessions(), ['main'])
  const closed = next(client, 'connection')
  await client.logout()
  const state = await closed
  assert.equal(state.status === 'closed' && state.reason?.code, 'LOGGED_OUT')
  const { account } = client
  assert.equal(account, undefined)
  assert.deepEqual(await store.sessions(), [])
  await linkClient(client, server.phone('1555002'))
  assert.equal(client.account?.phone, '1555002')
})

test('checks its options', () => {
  const store = memoryStore()
  const invalid = [
    {},
    { store: {} },
    { store, session: '' },
    { store, queue: { concurrency: 0 } },
    { store, queue: { rate: { messages: 0, seconds: 1 } } },
    { store, queue: { rate: { messages: 1, seconds: NaN } } },
    { store, reconnect: { minDelayMs: 100, maxDelayMs: 10 } },
    { store, queryTimeoutMs: -1 }
  ]
  for (const options of invalid) {
    assert.throws(() => new Client(options as never), { code: 'INVALID_ARGUMENT' })
  }
})
