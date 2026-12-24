import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startServer, until } from '../support/session.ts'
import { startBot } from '../support/messages.ts'

test('sends and receives texts in a private chat', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001', { name: 'Bot' }))

  const sent = await ana.send(bot.phone, 'hola')
  const received = await bot.event('message')
  assert.equal(received.id, sent.id)
  assert.equal(received.text, 'hola')
  assert.deepEqual(received.content, { type: 'text', text: 'hola', link: undefined })
  assert.equal(received.chat, ana.jid)
  assert.deepEqual(received.sender, {
    jid: ana.jid,
    phone: '5215550002',
    lid: ana.lid,
    username: undefined,
    name: 'Ana'
  })
  assert.equal(received.fromMe, false)
  assert.equal(received.isGroup, false)
  assert.ok(Math.abs(received.timestamp.getTime() - Date.now()) < 5000)

  const answer = await received.reply('qué tal')
  const seen = await ana.next('message')
  assert.equal(seen.id, answer.id)
  assert.equal(seen.text, 'qué tal')
  assert.equal(seen.chat, bot.phone.jid)
  assert.equal(seen.quoted?.id, sent.id)
  assert.equal(seen.quoted.text, 'hola')
  assert.equal(seen.quoted.fromMe, true)

  // The phone of the account sees everything too.
  const copies = [await bot.phone.next('message'), await bot.phone.next('message')]
  assert.deepEqual(
    copies.map(({ text, chat, fromMe }) => ({ text, chat, fromMe })),
    [
      { text: 'hola', chat: ana.jid, fromMe: false },
      { text: 'qué tal', chat: ana.jid, fromMe: true }
    ]
  )
  await until(() => bot.phone.devices.get(1)!.unacknowledged.size === 0)
  assert.deepEqual(bot.errors, [])
})

test('the first answer to somebody only has to ask for their devices', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001'))
  const own = bot.phone.lid
  await until(() => bot.session.keyRing.sessions.get(own) !== undefined)
  await ana.send(bot.phone, 'hola')
  const received = await bot.event('message')
  const { mock: queries } = context.mock.method(bot.session, 'query')
  await received.reply('qué tal')
  const asked = queries.calls.map(({ arguments: [query] }) => query.xmlns)
  // Others can happen meanwhile, like the ones of the history, but the message does not wait for them.
  assert.deepEqual(
    asked.filter(xmlns => xmlns === 'usync' || xmlns === 'encrypt'),
    ['usync']
  )
})
