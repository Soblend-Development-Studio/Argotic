import assert from 'node:assert/strict'
import { test } from 'node:test'

import { startBot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

for (const addressing of ['lid', 'pn'] as const) {
  test(`talks in a group that names people by ${addressing}`, async context => {
    const server = await startServer(context)
    const [ana, leo] = [server.phone('5215550002', { name: 'Ana' }), server.phone('5215550003')]
    const bot = await startBot(context, server, server.phone('5215550001'))
    const group = server.group('Team', [ana, leo, bot.phone], { addressing })

    const first = await ana.send(group, {
      text: 'hola @5215550001 y @5215550003',
      mentions: ['5215550001', '5215550003']
    })
    const received = await bot.event('message')
    assert.equal(received.chat, group.jid)
    assert.equal(received.isGroup, true)
    assert.equal(received.sender.jid, ana.jid)
    assert.equal(received.sender.name, 'Ana')
    // Leo has not said anything yet, so the bot only knows the name that the group gives them.
    assert.deepEqual(received.mentions, [bot.phone.jid, addressing === 'lid' ? leo.lid : leo.jid])
    assert.equal(received.mentionsMe, true)
    const [mine, theirs] = [bot.phone, leo].map(
      phone => phone[addressing === 'lid' ? 'lid' : 'jid']
    )
    const user = (jid: string) => jid.slice(0, jid.indexOf('@'))
    assert.equal(received.text, `hola @${user(mine)} y @${user(theirs)}`)

    assert.equal((await leo.next('message')).id, first.id)

    const answer = await received.reply('presente')
    for (const phone of [ana, leo]) {
      const reply = await phone.next('message')
      assert.equal(reply.id, answer.id)
      assert.equal(reply.sender.jid, bot.phone.jid)
      assert.equal(reply.quoted?.id, first.id)
      assert.equal(reply.quoted.sender.jid, ana.jid)
      assert.equal(reply.quoted.fromMe, phone === ana)
    }
    // The key of the group is shared only once.
    await bot.messenger.send(group.jid, 'dos')
    await bot.messenger.send(group.jid, 'tres')
    assert.equal((await ana.next('message')).text, 'dos')
    assert.equal((await ana.next('message')).text, 'tres')
    await until(() => bot.phone.devices.get(1)!.unacknowledged.size === 0)
    assert.deepEqual(bot.errors, [])
  })
}

test('replaces the key of a group when somebody leaves, and shares it with who joins', async context => {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Team', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'uno')
  group.add([leo])
  await bot.event('group')
  await bot.messenger.send(group.jid, 'dos')
  assert.equal((await leo.next('message')).text, 'dos')
  const { keyRing } = bot.session
  const before = keyRing.groupKeys.get(group.jid)
  group.remove([leo])
  await bot.event('group', 1)
  await bot.messenger.send(group.jid, 'tres')
  assert.notEqual(keyRing.groupKeys.get(group.jid), before)
  assert.deepEqual([...keyRing.groupKeyHolders.get(group.jid)!].sort(), [ana.lid, bot.phone.lid])
  const texts = [await ana.next('message'), await ana.next('message'), await ana.next('message')]
  assert.deepEqual(
    texts.map(({ text }) => text),
    ['uno', 'dos', 'tres']
  )
})

test('writes to the new devices of the members', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Team', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'uno')
  const other = await startBot(context, server, ana)
  await bot.messenger.send(group.jid, 'dos')
  assert.equal((await other.event('message')).text, 'dos')
  assert.equal(other.events.undecryptable, undefined)
})

test('finds out that a member has a new device even if nobody said it', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Team', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'uno')
  const { devices } = bot.session
  const { forget } = devices
  devices.forget = () => undefined
  const other = await startBot(context, server, ana)
  devices.forget = forget
  // The new device cannot read this one, and asks for it. The next one is already for everybody.
  await bot.messenger.send(group.jid, 'dos')
  const missed = await other.event('undecryptable')
  assert.equal(missed.reason, 'no-sender-key')
  assert.equal(missed.chat, group.jid)
  assert.equal((await other.event('message')).text, 'dos')
  await bot.messenger.send(group.jid, 'tres')
  assert.equal((await other.event('message', 1)).text, 'tres')
  assert.equal(other.events.undecryptable?.length, 1)
})
