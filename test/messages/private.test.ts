import assert from 'node:assert/strict'
import { test } from 'node:test'
import { holdAnswers, startBot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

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

test('the first answer to somebody does not wait for anything', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await until(() => bot.session.keyRing.sessions.get(bot.phone.lid) !== undefined)
  await ana.send(bot.phone, 'hola')
  const received = await bot.event('message')
  const { release } = holdAnswers(context, bot.session, 'usync', 'encrypt')
  await received.reply('qué tal')
  assert.equal((await ana.next('message')).text, 'qué tal')
  release()
})

test('asks for the devices and the keys of somebody at the same time', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await until(() => bot.session.keyRing.sessions.get(bot.phone.lid) !== undefined)
  // Without the private identifier, which comes with the devices, there would be no keys to ask for.
  await bot.directory.of(server.group('Equipo', [ana, bot.phone]).jid)
  const { asked, release } = holdAnswers(context, bot.session, 'usync')
  const sending = bot.messenger.send(ana.jid, 'hola')
  await until(() => asked.includes('encrypt'))
  release()
  await sending
  // Others can happen meanwhile, like the ones of the history, but the message does not need them.
  const needed = asked.filter(kind => kind === 'usync' || kind === 'encrypt')
  assert.deepEqual(needed, ['usync', 'encrypt'])
  assert.equal((await ana.next('message')).text, 'hola')
})
