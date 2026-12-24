import assert from 'node:assert/strict'
import { test } from 'node:test'
import { STATUS_JID } from '../../src/binary/jid.ts'
import { childrenOf, filterChildren, findChild, node } from '../../src/binary/node.ts'
import { pad } from '../../src/messages/padding.ts'
import { Message, encode } from '../../src/proto/index.ts'
import { OutgoingSenderKey } from '../../src/signal/sender-key.ts'
import { SignalSession } from '../../src/signal/session.ts'
import { recordSent, startBot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

test('publishes statuses for the chosen people', async context => {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  await assert.rejects(bot.messenger.send(STATUS_JID, 'para nadie'), { code: 'INVALID_ARGUMENT' })

  const sent = recordSent(bot.session)
  const recipients = [ana.jid, leo.number]
  await bot.messenger.send(STATUS_JID, { text: 'hoy', background: '#F2401B' }, { recipients })
  const status = await ana.next('status')
  assert.deepEqual([status.chat, status.sender.jid], [STATUS_JID, bot.phone.jid])
  assert.deepEqual([status.text, status.isStatus], ['hoy', true])
  assert.equal(status.raw.extendedTextMessage?.backgroundArgb, 0xfff2401b)
  assert.equal((await leo.next('status')).text, 'hoy')

  // Those who can see the next one are the same, and already have the key.
  await bot.messenger.send(STATUS_JID, 'mañana')
  assert.equal((await ana.next('status')).text, 'mañana')
  assert.equal((await leo.next('status')).text, 'mañana')
  const [first, second] = sent.map(stanza => childrenOf(findChild(stanza, 'participants')))
  const people = [ana.lid, leo.lid, bot.phone.lid]
  assert.deepEqual(first.map(({ attrs }) => attrs.jid).sort(), people.sort())
  assert.ok(first.every(copy => findChild(copy, 'enc')))
  assert.deepEqual(second, [
    node('to', { jid: ana.lid }),
    node('to', { jid: leo.lid }),
    node('to', { jid: bot.phone.lid })
  ])
  assert.deepEqual(findChild(sent[0], 'meta')?.attrs, { status_setting: 'contacts' })

  await bot.messenger.send(STATUS_JID, 'solo para ana', { recipients: [ana.jid] })
  assert.equal((await ana.next('status')).text, 'solo para ana')
  await assert.rejects(leo.next('status', 50), { code: 'QUERY_TIMEOUT' })
  await assert.rejects(
    bot.messenger.send(STATUS_JID, { text: 'x', background: 'rojo' }, { recipients }),
    { code: 'INVALID_ARGUMENT' }
  )
})

test('deletes a status, and tells who saw it', async context => {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  const recipients = [ana.jid, leo.jid]
  const sent = await bot.messenger.send(STATUS_JID, 'hoy', { recipients })
  await ana.markRead(await ana.next('status'))
  await until(() => bot.events.receipt?.some(({ status }) => status === 'read') === true)
  const read = bot.events.receipt!.find(({ status }) => status === 'read')!
  assert.deepEqual([read.chat, read.sender.jid, read.ids], [STATUS_JID, ana.jid, [sent.id]])

  await sent.delete()
  for (const phone of [ana, leo]) {
    const { target, chat } = await phone.next('delete')
    assert.deepEqual([target.id, chat], [sent.id, STATUS_JID])
  }
})

test('reads the statuses of others, and answers them in private', async context => {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  const recipients = [bot.phone.jid, leo.jid]
  await ana.send(STATUS_JID, 'de viaje', { recipients })
  const status = await bot.event('status')
  assert.deepEqual([status.text, status.sender.jid], ['de viaje', ana.jid])
  assert.equal(bot.events.message, undefined)
  await until(() => bot.phone.devices.get(1)!.unacknowledged.size === 0)

  const sent = recordSent(bot.session)
  await status.react('❤️')
  const reaction = await ana.next('reaction')
  assert.deepEqual([reaction.emoji, reaction.chat], ['❤️', STATUS_JID])
  assert.deepEqual([reaction.target.id, reaction.target.fromMe], [status.id, true])
  await assert.rejects(leo.next('reaction', 50), { code: 'QUERY_TIMEOUT' })
  assert.deepEqual(filterChildren(sent[0], 'enc'), [node('enc', { v: '2', type: 'skmsg' })])

  await status.reply('¡disfruta!')
  const answer = await ana.next('message')
  assert.deepEqual([answer.chat, answer.text], [bot.phone.jid, '¡disfruta!'])
  assert.deepEqual([answer.quoted?.id, answer.quoted?.chat], [status.id, STATUS_JID])

  await ana.react(await ana.send(STATUS_JID, 'otra', { recipients }), '👍')
  await bot.messenger.markRead(await bot.event('status', 1))
  let receipt = await ana.next('receipt')
  while (receipt.status !== 'read') receipt = await ana.next('receipt')
  assert.deepEqual([receipt.chat, receipt.sender.jid], [STATUS_JID, bot.phone.jid])
  assert.deepEqual(bot.errors, [])
})

test('reads statuses that use a session of their own', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const device = bot.phone.devices.get(1)!
  const { identity } = ana.credentials
  const session = SignalSession.initiate(identity, device.takeBundle())
  const key = OutgoingSenderKey.create()
  const share = encode(Message, {
    senderKeyDistributionMessage: {
      groupId: STATUS_JID,
      axolotlSenderKeyDistributionMessage: key.distribution()
    }
  })
  for (const text of ['uno', 'dos']) {
    const { type, body } = session.encrypt(identity, pad(share))
    const content = key.encrypt(pad(encode(Message, { conversation: text })))
    const attributes = {
      from: STATUS_JID,
      participant: ana.lid,
      participant_pn: ana.jid,
      id: text,
      type: 'text',
      t: '1700000000'
    }
    device.deliver(
      node('status', attributes, [
        node('enc', { v: '2', type }, body),
        node('enc', { v: '2', type: 'skmsg' }, content),
        node('meta', { session_scope: 'status' })
      ])
    )
  }
  assert.equal((await bot.event('status')).text, 'uno')
  assert.equal((await bot.event('status', 1)).text, 'dos')
  assert.equal(bot.session.keyRing.sessions.get(ana.lid), undefined)
  await until(() => device.unacknowledged.size === 0)
  assert.deepEqual(bot.errors, [])
})
