import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { LateCopies } from '../../src/messages/late-copies.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { holdAnswers, recordSent, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

const textsOf = (bot: Bot) => bot.events.message?.map(({ text }) => text) ?? []

/** Links another client to a phone, and WhatsApp does not tell the bot. */
async function linkSilently(
  context: TestContext,
  server: MockServer,
  phone: MockPhone,
  { session: { devices } }: Bot
): Promise<Bot> {
  const { forget } = devices
  devices.forget = () => undefined
  const linked = await startBot(context, server, phone)
  devices.forget = forget
  return linked
}

test('the other devices of somebody receive in order what was sent without them', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const linked = await startBot(context, server, ana)
  await ana.send(bot.phone, 'hola')
  const received = await bot.event('message')
  const { release } = holdAnswers(context, bot.session, 'usync')
  for (const text of ['uno', 'dos', 'tres']) await received.reply(text)
  for (const text of ['uno', 'dos', 'tres']) assert.equal((await ana.next('message')).text, text)
  assert.deepEqual(textsOf(linked), ['hola'])
  release()
  await linked.event('message', 1)
  await received.reply('cuatro')
  await linked.event('message', 4)
  assert.deepEqual(textsOf(linked), ['hola', 'uno', 'dos', 'tres', 'cuatro'])

  await bot.messenger.outbox.settle()
  const sent = recordSent(bot.session)
  await received.reply('cinco')
  assert.equal((await linked.event('message', 5)).text, 'cinco')
  assert.equal(sent.length, 1)
  for (const text of ['cuatro', 'cinco']) assert.equal((await ana.next('message')).text, text)
  await assert.rejects(ana.next('message', 50), { code: 'QUERY_TIMEOUT' })
  assert.equal(linked.events.undecryptable, undefined)
  assert.deepEqual(bot.errors, [])
})

test('copies that are lost with the connection are sent again', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const linked = await startBot(context, server, ana)
  await ana.send(bot.phone, 'hola')
  const received = await bot.event('message')
  const { deliver } = bot.session
  let isLost = false
  bot.session.deliver = stanza => {
    if (stanza.attrs.device_fanout === 'false' && !isLost) {
      isLost = true
      server.disconnectAll()
    }
    return deliver.call(bot.session, stanza)
  }
  await received.reply('uno')
  assert.equal((await linked.event('message', 1)).text, 'uno')
  assert.equal(isLost, true)
  assert.deepEqual(bot.errors, [])
})

test('a device that nobody announced does not miss the message that finds it', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  await bot.messenger.send(ana.jid, 'uno')
  await until(() => bot.session.devices.isKnown(ana.jid))
  const linked = await linkSilently(context, server, ana, bot)
  await bot.messenger.send(ana.jid, 'dos')
  assert.equal((await linked.event('message')).text, 'dos')
  assert.equal(linked.events.undecryptable, undefined)
})

test('an outdated list does not delay the next message to a group', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Equipo', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'uno')
  const linked = await linkSilently(context, server, ana, bot)
  await linked.session.stop()
  const { asked, release } = holdAnswers(context, bot.session, 'w:g2', 'usync')
  await bot.messenger.send(group.jid, 'dos')
  await bot.messenger.send(group.jid, 'tres')
  assert.deepEqual(asked, ['w:g2'])
  release()
  const { sessions } = bot.session.keyRing
  await until(() => sessions.get(ana.devices.get(1)!.lid) !== undefined)
  await bot.messenger.send(group.jid, 'cuatro')
  assert.deepEqual(asked, ['w:g2', 'usync', 'encrypt'])

  // The first ones were sent without the key for this device, so it has to ask for them.
  await linked.session.start()
  await linked.event('message', 2)
  assert.deepEqual(textsOf(linked).sort(), ['cuatro', 'dos', 'tres'])
})

test('asks only once why the server counts other devices', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Equipo', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'hola')
  await bot.messenger.send(ana.jid, 'hola')
  const { deliver } = bot.session
  bot.session.deliver = async stanza => {
    const answer = await deliver.call(bot.session, stanza)
    return { ...answer, attrs: { ...answer.attrs, phash: '2:AAAAAAAA' } }
  }
  const { asked } = holdAnswers(context, bot.session)
  for (const [chat, questions] of [
    [ana.jid, ['usync']],
    [group.jid, ['w:g2', 'usync']]
  ] as const) {
    await bot.messenger.send(chat, 'uno')
    await until(() => asked.length === questions.length)
    await bot.messenger.send(chat, 'dos')
    await bot.messenger.outbox.settle()
    assert.deepEqual(asked.splice(0), questions)
  }
})

test('closing waits until every device has its copy', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server), phone)
  const linked = await startBot(context, server, ana)
  await ana.send(phone, 'hola')
  const received = await next(client, 'message')
  await received.reply('adiós')
  await client.close()
  assert.equal((await linked.event('message', 1)).text, 'adiós')
})

test('a copy that fails does not stop the next ones', async () => {
  const failures: unknown[] = []
  const late = new LateCopies(cause => failures.push(cause))
  const problem = new Error('The disk is full')
  let isSent = false
  late.add('ana', new Set(['phone']), () => Promise.reject(problem))
  late.add('ana', new Set(['phone', 'tablet']), () => {
    isSent = true
    return Promise.resolve()
  })
  assert.equal(late.isBehind('ana', 'phone'), false)
  assert.equal(late.isBehind('ana', 'tablet'), true)
  assert.equal(late.isBehind('leo', 'tablet'), false)
  await late.settle()
  assert.deepEqual([isSent, failures], [true, [problem]])
  assert.equal(late.isBehind('ana', 'tablet'), false)
})
