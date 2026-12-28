import assert from 'node:assert/strict'
import { test } from 'node:test'
import { node, type BinaryNode } from '../../src/binary/node.ts'
import { AddressBook } from '../../src/session/addresses.ts'
import { DeviceDirectory } from '../../src/session/devices.ts'
import type { Query } from '../../src/session/queries.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { SessionStore } from '../../src/store/session-store.ts'
import { createSession, pairSession, startServer, until } from '../support/session.ts'

const host = { onError: (error: Error) => assert.fail(error) }

test('remembers which phone number and identifier are the same person', async () => {
  const store = memoryStore()
  const storage = new SessionStore(store, 's', host)
  const book = new AddressBook(storage)
  assert.equal(book.load(['521@s.whatsapp.net', '99@lid']), undefined)
  book.learn('99:3@lid', '521:4@s.whatsapp.net')
  assert.equal(book.lidOf('521:7@s.whatsapp.net'), '99@lid')
  assert.equal(book.phoneOf('99@lid'), '521@s.whatsapp.net')
  assert.equal(book.lidOf('99:2@lid'), '99@lid')
  assert.equal(book.phoneOf('521@s.whatsapp.net'), '521@s.whatsapp.net')
  book.learn('120@g.us', '99@lid')
  book.learn(undefined, '99@lid')
  assert.equal(book.phoneOf('99@lid'), '521@s.whatsapp.net')

  await storage.journal.settled()
  const restored = new AddressBook(new SessionStore(store, 's', host))
  assert.equal(restored.lidOf('521@s.whatsapp.net'), undefined, 'not loaded yet')
  await restored.load(['521@s.whatsapp.net'])
  assert.equal(restored.lidOf('521@s.whatsapp.net'), '99@lid')
})

test('asks for the devices of a user once, whatever name it is given', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const mine = createSession(context, server)
  const session = await pairSession(mine, server.phone('5215550001'))
  const other = createSession(context, server)
  await pairSession(other, ana)

  const { devices, addresses } = session
  assert.deepEqual(devices.of(ana.jid), [])
  await devices.load([ana.jid, session.account.jid])
  assert.equal(addresses.lidOf(ana.jid), ana.lid)
  const linked = ana.devices.get(1)!
  assert.deepEqual(devices.of(ana.jid), [ana.jid, linked.jid])
  assert.deepEqual(devices.of(ana.lid), [ana.lid, linked.lid])
  assert.equal(devices.of(session.account.jid).length, 2)
  assert.equal(devices.load([ana.lid, ana.jid]), undefined, 'nothing left to ask')

  const change = server.notification('devices', ana.jid, [node('add')])
  ana.unlinkDevices()
  server
    .phone('5215550001')
    .devices.get(1)!
    .deliver({ ...change, attrs: { ...change.attrs } })
  await until(() => devices.of(ana.jid).length === 0)
  await devices.load([ana.jid])
  assert.deepEqual(devices.of(ana.jid), [ana.jid])
})

test('understands hosted devices and users without WhatsApp', async context => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const queries: Query[] = []
  const answer = node('iq', { type: 'result' }, [
    node('usync', {}, [
      node('list', {}, [
        node('user', { jid: '521@s.whatsapp.net' }, [
          node('devices', {}, [
            node('device-list', {}, [
              node('device', { id: '0' }),
              node('device', { id: '99', is_hosted: 'true' }),
              node('device', { id: 'x' }),
              node('other', { id: '5' })
            ])
          ]),
          node('lid', { val: '77@lid' })
        ])
      ])
    ])
  ])
  const storage = new SessionStore(memoryStore(), 's', host)
  const directory = new DeviceDirectory(storage, new AddressBook(storage), query => {
    queries.push(query)
    return Promise.resolve<BinaryNode>(answer)
  })
  await directory.load(['521@s.whatsapp.net', '522@s.whatsapp.net'])
  assert.deepEqual(directory.of('521@s.whatsapp.net'), ['521@s.whatsapp.net', '521:99@hosted'])
  assert.deepEqual(directory.of('77@lid'), ['77@lid', '77:99@hosted.lid'])
  assert.deepEqual(directory.of('522@s.whatsapp.net'), [])
  assert.equal(directory.load(['522@s.whatsapp.net']), undefined)
  assert.equal(queries.length, 1)

  const day = 24 * 3600 * 1000
  context.mock.timers.tick(29 * day)
  assert.equal(directory.load(['521@s.whatsapp.net']), undefined)
  context.mock.timers.tick(day)
  await directory.load(['521@s.whatsapp.net'])
  assert.equal(queries.length, 2, 'lists are refreshed every month')
})
