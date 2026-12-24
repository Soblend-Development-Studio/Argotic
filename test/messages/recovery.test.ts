import assert from 'node:assert/strict'
import { test } from 'node:test'
import { node, type BinaryNode } from '../../src/binary/node.ts'
import { memoryStore } from '../../src/store/memory.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import { restartBot, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'
import { slowStore } from '../support/store.ts'

const linked = (bot: Bot) => bot.phone.devices.get(1)!
const textsOf = (bot: Bot) => bot.events.message?.map(({ text }) => text) ?? []

/** Keeps what a phone should receive until the returned function is called. */
function holdDeliveries(phone: MockPhone): () => void {
  const held: BinaryNode[] = []
  phone.deliver = stanza => void held.push(stanza)
  return () => {
    Reflect.deleteProperty(phone, 'deliver')
    for (const stanza of held) phone.deliver(stanza)
  }
}

for (const [kind, createStore] of [
  ['memory', memoryStore],
  ['slow', () => slowStore(memoryStore())]
] as const) {
  test(`receives in order what arrived while it was away, with a ${kind} store`, async context => {
    const server = await startServer(context)
    const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
    const store = createStore()
    const bot = await startBot(context, server, server.phone('5215550001'), { store })
    const group = server.group('Team', [ana, leo, bot.phone])
    await ana.send(bot.phone, '1')
    await bot.event('message')
    await bot.session.stop()

    for (let index = 2; index < 40; index++) {
      const [phone, chat] = [index % 3 ? ana : leo, index % 2 ? bot.phone : group]
      await phone.send(chat, String(index))
    }
    await bot.session.start()
    await until(() => textsOf(bot).length === 39)
    assert.deepEqual(
      textsOf(bot),
      Array.from({ length: 39 }, (_, index) => String(index + 1))
    )
    await until(() => bot.log.at(-1) === 'caughtUp' && linked(bot).unacknowledged.size === 0)
    assert.deepEqual(bot.errors, [])
  })
}

test('does not repeat a message whose confirmation was lost', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  linked(bot).acknowledge = () => undefined
  await ana.send(bot.phone, 'uno')
  await ana.send(bot.phone, 'dos')
  await bot.event('message', 1)
  Reflect.deleteProperty(linked(bot), 'acknowledge')
  const pending = [...linked(bot).unacknowledged.values()]
  const fromPeople = pending.filter(({ tag, attrs }) => tag === 'message' && !attrs.category)
  assert.equal(fromPeople.length, 2)
  server.disconnectAll()
  await until(() => linked(bot).unacknowledged.size === 0)
  await ana.send(bot.phone, 'tres')
  await bot.event('message', 2)
  assert.deepEqual(textsOf(bot), ['uno', 'dos', 'tres'])
  assert.equal(bot.events.undecryptable, undefined)
})

test('asks again for a message that it cannot decrypt', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await ana.send(bot.phone, 'hola')
  await (await bot.event('message')).reply('hola')
  bot.session.keyRing.sessions.delete(ana.lid)

  const sent = await ana.send(bot.phone, 'me lees?')
  const failure = await bot.event('undecryptable')
  assert.equal(failure.id, sent.id)
  assert.equal(failure.reason, 'no-session')
  assert.equal(failure.chat, ana.jid)
  const recovered = await bot.event('message', 1)
  assert.equal(recovered.id, sent.id)
  assert.equal(recovered.text, 'me lees?')
  await recovered.reply('sí')
  await ana.next('message')
  assert.equal((await ana.next('message')).text, 'sí')
  await until(() => linked(bot).unacknowledged.size === 0)
  assert.deepEqual(bot.errors, [])
})

test('sends again what others cannot decrypt, even after a restart', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const store = memoryStore()
  const phone = server.phone('5215550001')
  const bot = await startBot(context, server, phone, { store })
  await bot.messenger.send(ana.jid, 'uno')
  await ana.next('message')
  await ana.send(bot.phone, 'así la sesión deja de ser nueva')
  await bot.event('message')

  const { lid } = bot.session.account
  ana.keyRing.sessions.delete(lid!)
  const sent = await bot.messenger.send(ana.jid, 'dos')
  assert.equal((await ana.next('undecryptable')).id, sent.id)
  const recovered = await ana.next('message')
  assert.deepEqual([recovered.id, recovered.text], [sent.id, 'dos'])
  await ana.send(bot.phone, 'recibido')
  await bot.event('message', 1)

  const release = holdDeliveries(ana)
  ana.keyRing.sessions.delete(lid!)
  const last = await bot.messenger.send(ana.jid, 'tres')
  await bot.session.stop()
  const again = await restartBot(context, server, phone, { store })
  release()
  assert.equal((await ana.next('undecryptable')).id, last.id)
  assert.equal((await ana.next('message')).text, 'tres')
  assert.deepEqual([...bot.errors, ...again.errors], [])
})

test('does not send a message again to somebody who was not in the chat', async context => {
  const server = await startServer(context)
  const [ana, eve] = [server.phone('5215550002'), server.phone('5215550666')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  const secret = await bot.messenger.send(ana.jid, 'solo para Ana')
  const retry = (from: string) =>
    node('receipt', { from, id: secret.id, type: 'retry', t: '1' }, [
      node('retry', { id: secret.id, count: '1', t: '1', v: '1' })
    ])
  linked(bot).deliver(retry(eve.lid))
  linked(bot).deliver(retry(ana.lid))
  await ana.next('message')
  await until(() => linked(bot).unacknowledged.size === 0)
  await assert.rejects(eve.next('message', 50), { code: 'QUERY_TIMEOUT' })
  await assert.rejects(eve.next('undecryptable', 1), { code: 'QUERY_TIMEOUT' })
})

test('asks its phone for what WhatsApp does not deliver', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001'))
  const { deliver } = linked(bot)
  // The server leaves out the content, as it does with devices that the sender did not know about.
  linked(bot).deliver = stanza =>
    deliver.call(linked(bot), { ...stanza, content: [node('unavailable')] })
  const sent = await ana.send(bot.phone, 'para el teléfono')
  Reflect.deleteProperty(linked(bot), 'deliver')

  const failure = await bot.event('undecryptable')
  assert.equal(failure.reason, 'unavailable')
  const recovered = await bot.event('message')
  assert.equal(recovered.id, sent.id)
  assert.equal(recovered.text, 'para el teléfono')
  assert.deepEqual([recovered.chat, recovered.sender.jid], [ana.jid, ana.jid])
  assert.equal(recovered.sender.name, 'Ana')
  await until(() => linked(bot).unacknowledged.size === 0)

  linked(bot).deliver({
    tag: 'message',
    attrs: { from: ana.lid, id: 'ONCE', t: '1', type: 'media' },
    content: [node('unavailable', { type: 'view_once' })]
  })
  assert.equal((await bot.event('undecryptable', 1)).id, 'ONCE')
  assert.deepEqual(bot.errors, [])
})
