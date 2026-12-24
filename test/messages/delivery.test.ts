import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findChild, node, type BinaryNode } from '../../src/binary/node.ts'
import { hmacSha256 } from '../../src/crypto/primitives.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import { attachMessenger, recordSent, startBot } from '../support/messages.ts'
import { createSession, pairSession, startServer, until } from '../support/session.ts'

test('shares with the other clients of the account what is sent from one of them', async context => {
  const server = await startServer(context)
  const [ana, phone] = [server.phone('5215550002'), server.phone('5215550001')]
  const first = await startBot(context, server, phone)
  const second = await startBot(context, server, phone)
  const sent = await first.messenger.send(ana.jid, 'desde el primero')
  const copy = await second.event('message')
  assert.equal(copy.id, sent.id)
  assert.equal(copy.fromMe, true)
  assert.equal(copy.chat, ana.jid)
  assert.equal(copy.sender.jid, phone.jid)
  await ana.next('message')

  await copy.reply('desde el segundo')
  assert.equal((await ana.next('message')).quoted?.id, sent.id)
  assert.equal((await first.event('message')).text, 'desde el segundo')

  await ana.send(phone, 'para todos')
  assert.equal((await first.event('message', 1)).text, 'para todos')
  assert.equal((await second.event('message', 1)).text, 'para todos')

  // A note to oneself has no other recipients than the devices of the account.
  await second.messenger.send(phone.jid, 'nota')
  const note = await first.event('message', 2)
  assert.deepEqual([note.text, note.chat, note.fromMe], ['nota', phone.jid, true])
  assert.deepEqual([...first.errors, ...second.errors], [])
})

test('tells when messages are delivered, read and played', async context => {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Team', [ana, leo, bot.phone])
  const direct = await bot.messenger.send(ana.jid, 'hola')
  const delivered = await bot.event('receipt')
  assert.deepEqual([delivered.status, delivered.ids], ['delivered', [direct.id]])
  assert.deepEqual([delivered.chat, delivered.sender.jid], [ana.jid, ana.jid])
  await ana.markRead(await ana.next('message'))
  assert.equal((await bot.event('receipt', 1)).status, 'read')

  const shared = await bot.messenger.send(group.jid, 'a todos')
  await leo.markRead(await leo.next('message'))
  await until(() =>
    bot.events.receipt!.some(({ status, chat }) => status === 'read' && chat !== ana.jid)
  )
  const read = bot.events.receipt!.find(
    ({ status, chat }) => status === 'read' && chat === group.jid
  )
  assert.deepEqual([read?.ids, read?.sender.jid], [[shared.id], leo.jid])

  await ana.send(bot.phone, 'uno')
  await ana.send(bot.phone, 'dos')
  await ana.send(group, 'tres')
  await bot.event('message', 2)
  await bot.messenger.markRead(...bot.events.message!)
  await bot.events.message![0].markPlayed()
  await bot.privacy.update({ readReceipts: false })
  await bot.events.message![1].markRead()
  assert.deepEqual(await readsSeenBy(ana, 3), [
    [2, bot.phone.jid, 'read'],
    [1, group.jid, 'read'],
    [1, bot.phone.jid, 'played']
  ])
  // Ana does not find out about the last one, but the phone of the account does.
  await assert.rejects(readsSeenBy(ana, 1, 50), { code: 'QUERY_TIMEOUT' })
  assert.deepEqual((await readsSeenBy(bot.phone, 6)).at(-1), [1, ana.jid, 'read'])
})

/** Skips the receipts that only say that something was delivered. */
async function readsSeenBy(
  phone: MockPhone,
  count: number,
  timeoutMs?: number
): Promise<unknown[]> {
  const seen: unknown[] = []
  while (seen.length < count) {
    const { ids, chat, status } = await phone.next('receipt', timeoutMs)
    if (status !== 'delivered') seen.push([ids.length, chat, status])
  }
  return seen
}

test('proves that it is not a stranger to those it writes to', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  // The phone says with the history how to prove it.
  await bot.session.addresses.load([ana.jid])
  await bot.session.devices.load([ana.jid])
  await until(() => bot.messenger.tokens.nodesFor(ana.jid)[0]?.tag === 'cstoken')
  const sent = recordSent(bot.session)
  bot.messenger.tokens.acceptSalt(undefined)
  await bot.messenger.send(ana.jid, 'uno')
  bot.messenger.tokens.acceptSalt(Buffer.from('salt'))
  await bot.messenger.send(ana.jid, 'dos')
  await ana.send(bot.phone, 'hola')
  await until(() => bot.messenger.tokens.nodesFor(ana.jid)[0].tag === 'tctoken')
  await bot.messenger.send(ana.jid, 'tres')
  const [without, derived, given] = sent
  assert.equal(findChild(without, 'cstoken'), undefined)
  const proof = hmacSha256(Buffer.from('salt'), Buffer.from(ana.lid))
  assert.deepEqual(findChild(derived, 'cstoken')?.content, proof)
  assert.ok(findChild(given, 'tctoken'))
  assert.equal(findChild(given, 'cstoken'), undefined)

  const restarted = attachMessenger(
    createSession(context, server, { store: bot.session.storage.store }),
    bot.phone
  )
  await restarted.messenger.load()
  await restarted.session.storage.journal.settled()
  await restarted.session.addresses.load([ana.jid])
  await restarted.session.load()
  await restarted.messenger.tokens.loadPerson(ana.jid)
  assert.equal(restarted.messenger.tokens.nodesFor(ana.jid)[0].tag, 'tctoken')
})

test('keeps the conversation when the private identifier of somebody becomes known', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = attachMessenger(createSession(context, server), server.phone('5215550001'))
  // As if WhatsApp still did not say which identifier belongs to the phone number.
  const { learn } = bot.session.addresses
  bot.session.addresses.learn = () => undefined
  await pairSession(bot, bot.phone)
  await bot.messenger.send(ana.jid, 'por número')
  assert.equal((await ana.next('message')).text, 'por número')
  assert.ok(bot.session.keyRing.sessions.get(ana.jid))
  bot.session.addresses.learn = learn

  await ana.send(bot.phone, 'por identificador')
  const received = await bot.event('message')
  assert.equal(received.sender.jid, ana.jid)
  assert.equal(bot.session.keyRing.sessions.get(ana.jid), undefined)
  assert.ok(bot.session.keyRing.sessions.get(ana.lid))
  await received.reply('todo sigue igual')
  assert.equal((await ana.next('message')).text, 'todo sigue igual')
  assert.equal(bot.events.undecryptable, undefined)
})

test('says why a message could not be sent', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await assert.rejects(bot.messenger.send('5215559999', 'hola'), {
    code: 'NOT_ON_WHATSAPP',
    message: '5215559999@s.whatsapp.net does not have WhatsApp'
  })
  const foreign = server.group('Otros', [ana])
  await assert.rejects(bot.messenger.send(foreign.jid, 'hola'), error => {
    const { code, cause } = error as { code: string; cause: { status: number } }
    return code === 'SEND_FAILED' && cause.status === 403
  })
  await assert.rejects(bot.messenger.send('abc', 'hola'), { code: 'INVALID_ARGUMENT' })
  await bot.session.stop()
  await assert.rejects(bot.messenger.send(ana.jid, 'hola'), { code: 'CONNECTION_CLOSED' })
})

test('messages to the same chat leave in order, however long each takes to prepare', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await Promise.all(['1', '2', '3', '4'].map(text => bot.messenger.send(ana.jid, text)))
  const texts: (string | undefined)[] = []
  for (let index = 0; index < 4; index++) texts.push((await ana.next('message')).text)
  assert.deepEqual(texts, ['1', '2', '3', '4'])
})

test('uses the messages of a channel, which are not encrypted', async context => {
  const server = await startServer(context)
  const bot = await startBot(context, server, server.phone('5215550001'))
  const channel = '120363000000000001@newsletter'
  const device = bot.phone.devices.get(1)!
  const post = (attrs: BinaryNode['attrs'], text?: string) =>
    device.deliver(
      node('message', { from: channel, id: 'POST', t: '1700000000', server_id: '104', ...attrs }, [
        node('plaintext', {}, text && Buffer.from([0x0a, text.length, ...Buffer.from(text)]))
      ])
    )
  post({ type: 'text' }, 'novedades')
  const received = await bot.event('post')
  assert.deepEqual([received.text, received.chat, received.serverId], ['novedades', channel, 104])
  assert.equal(received.sender.jid, channel)
  post({ type: 'text', edit: '3' }, 'novedades!')
  const edit = await bot.event('edit')
  assert.deepEqual([edit.text, edit.target.id], ['novedades!', 'POST'])
  post({ type: 'text', edit: '8' })
  assert.equal((await bot.event('delete')).target.id, 'POST')
  await until(() => device.unacknowledged.size === 0)
  assert.deepEqual(bot.errors, [])
})
