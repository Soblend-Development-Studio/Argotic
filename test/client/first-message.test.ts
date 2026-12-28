import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { memoryStore, type Client } from '../../src/index.ts'
import { Queries, type Query } from '../../src/session/queries.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { startServer } from '../support/session.ts'

/** Kinds of queries that a message has to wait for. */
const NEEDED = new Set(['encrypt', 'usync', 'w:g2'])

/** The queries of every client from now on, without the ones that can happen in the meantime. */
function watchQueries(context: TestContext): string[] {
  const asked: string[] = []
  const { request } = Queries.prototype
  context.mock.method(
    Queries.prototype,
    'request',
    function (this: Queries, query: Query, send: Parameters<typeof request>[1]) {
      if (NEEDED.has(query.xmlns)) asked.push(query.xmlns)
      return request.call(this, query, send)
    }
  )
  return asked
}

/** The notices of WhatsApp take a moment to be read. */
async function waitForAdmin(client: Client, group: string, person: string, expected: boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await client.groups.isAdmin(group, person)) === expected) return
    await sleep(5)
  }
  assert.fail(`isAdmin should be ${expected}`)
}

test('after preparing a chat, its first message does not ask for anything', async context => {
  const server = await startServer(context)
  const [phone, ana, leo] = ['5215550001', '5215550002', '5215550003'].map(n => server.phone(n))
  const group = server.group('Equipo', [phone, ana, leo])
  const client = await linkClient(createClient(context, server), phone)
  await client.prepare(group.jid)
  await client.prepare(ana.number)
  const asked = watchQueries(context)
  await client.send(group.jid, 'a todos')
  await client.send(ana.number, 'solo a ti')
  assert.deepEqual(asked, [])
  assert.equal((await ana.next('message')).text, 'a todos')
  assert.equal((await ana.next('message')).text, 'solo a ti')
  assert.equal((await leo.next('message')).text, 'a todos')
})

test('remembers the groups after a restart, and what changed in the meantime', async context => {
  const server = await startServer(context)
  const [phone, ana, leo] = ['5215550001', '5215550002', '5215550003'].map(n => server.phone(n))
  const group = server.group('Equipo', [phone, ana])
  const store = memoryStore()
  const first = await linkClient(createClient(context, server, { store }), phone)
  await first.send(group.jid, 'uno')
  assert.equal(await first.groups.isAdmin(group.jid), true)
  assert.equal(await first.groups.isAdmin(group.jid, ana.number), false)
  await first.close()
  group.add([leo], phone)
  group.promote([ana], phone)

  const asked = watchQueries(context)
  const second = createClient(context, server, { store })
  await second.connect()
  await waitForAdmin(second, group.jid, ana.number, true)
  await second.send(group.jid, 'dos')
  assert.ok(!asked.includes('w:g2'))
  assert.equal((await leo.next('message')).text, 'dos')

  group.demote([ana])
  await waitForAdmin(second, group.jid, ana.number, false)
})

test('asks again about the groups when WhatsApp says that there were changes', async context => {
  const server = await startServer(context)
  const [phone, ana] = ['5215550001', '5215550002'].map(n => server.phone(n))
  const group = server.group('Equipo', [phone, ana])
  const client = await linkClient(createClient(context, server), phone)
  await client.prepare(group.jid)
  const asked = watchQueries(context)
  const [{ jid }] = await client.groups.list()
  assert.equal(jid, group.jid)
  assert.deepEqual(asked.splice(0), ['w:g2'])
  phone.devices.get(1)!.connection!.send({
    tag: 'ib',
    attrs: {},
    content: [{ tag: 'dirty', attrs: { type: 'groups' }, content: undefined }]
  })
  await client.query({ xmlns: 'w:p', type: 'get', to: 's.whatsapp.net' })
  await client.send(group.jid, 'hola')
  assert.deepEqual(asked, ['w:g2'])
})

test('can go on before WhatsApp says that it has the message', async context => {
  const server = await startServer(context)
  const [phone, ana] = ['5215550001', '5215550002'].map(n => server.phone(n))
  const client = await linkClient(createClient(context, server), phone)
  await client.prepare(ana.number)
  const acknowledgement = Promise.withResolvers<void>()
  const { expect } = Queries.prototype
  context.mock.method(Queries.prototype, 'expect', async function (this: Queries, id: string) {
    const answer = await expect.call(this, id)
    // The rest of the queries go through here too.
    if (id.startsWith('3EB0')) await acknowledgement.promise
    return answer
  })
  const sent = await client.send(ana.number, 'ya va', { waitForServer: false })
  assert.equal(sent.text, 'ya va')
  assert.ok(Math.abs(sent.timestamp.getTime() - Date.now()) < 5000)
  assert.equal((await ana.next('message')).id, sent.id)
  let isDone = false
  const waiting = client.send(ana.number, 'espero').then(() => (isDone = true))
  await ana.next('message')
  assert.equal(isDone, false)
  acknowledgement.resolve()
  await waiting
})

test('a failure is an error event only if the message had already left', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const group = server.group('Equipo', [phone, server.phone('5215550002')])
  const client = await linkClient(createClient(context, server), phone)
  const errors: Error[] = []
  client.on('error', error => errors.push(error))
  await assert.rejects(client.send('5219999999', 'hola', { waitForServer: false }), {
    code: 'NOT_ON_WHATSAPP'
  })
  assert.deepEqual(errors, [])

  await client.prepare(group.jid)
  group.members.delete(phone)
  const failed = next(client, 'error')
  await client.send(group.jid, 'hola', { waitForServer: false })
  assert.equal(((await failed) as { code?: string }).code, 'SEND_FAILED')
})
