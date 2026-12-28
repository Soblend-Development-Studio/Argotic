import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatChange } from '../../src/account/events.ts'
import { STATE_COLLECTIONS } from '../../src/app-state/mutations.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { restartBot, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'
import { slowStore } from '../support/store.ts'

const synced = async (bot: Bot) => (await bot.session.storage.list('app-state')).size

/** Waits until the client has everything that the phone had when it was linked. */
async function settle(bot: Bot): Promise<void> {
  while ((await synced(bot)) < STATE_COLLECTIONS.length) {
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

test('a client that is linked learns the settings of the account', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001', { name: 'Tienda' })
  const ana = server.phone('5215550002')
  await phone.contacts.save(ana.jid, 'Ana Ruiz')
  await phone.chats.pin(ana.jid)
  await ana.send(phone, 'hola')
  await phone.chats.star(await phone.next('message'))
  const bot = await startBot(context, server, phone)
  await settle(bot)

  const { person, ...contact } = await bot.event('contact')
  assert.deepEqual(contact, { type: 'name', name: 'Ana Ruiz', isInitial: true })
  assert.deepEqual([person.jid, person.lid], [ana.jid, ana.lid])
  const changes = bot.events.chat!.map(({ chat, type, isInitial }) => [chat, type, isInitial])
  assert.deepEqual(changes.sort(), [
    [ana.jid, 'messageStarred', true],
    [ana.jid, 'pinned', true],
    [ana.jid, 'unarchived', true]
  ])

  // The name is what others see, and only the client can tell it to the server.
  assert.equal(bot.session.account.name, 'Tienda')
  await bot.messenger.send(ana.jid, 'hola')
  assert.equal((await ana.next('message')).sender.name, 'Tienda')
  assert.deepEqual(bot.errors, [])
})

for (const [kind, createStore] of [
  ['memory', memoryStore],
  ['slow', () => slowStore(memoryStore())]
] as const) {
  test(`changes chats in the phone and in the other clients, with a ${kind} store`, async context => {
    const server = await startServer(context)
    const phone = server.phone('5215550001')
    const ana = server.phone('5215550002')
    const bot = await startBot(context, server, phone, { store: createStore() })
    const desk = await startBot(context, server, phone, { store: createStore() })
    await settle(bot)
    await settle(desk)
    const message = await ana.send(phone, 'hola')
    const received = await bot.event('message')

    const { chats } = bot
    await chats.mute(ana.jid, 3600)
    await chats.mute(ana.jid)
    await chats.unmute(ana.jid)
    await chats.pin(ana.jid)
    await chats.unpin(ana.jid)
    await chats.archive(ana.jid)
    await chats.unarchive(ana.jid)
    await chats.markUnread(ana.jid)
    await chats.markRead(ana.jid)
    await chats.star(received)
    await chats.unstar(received)
    await chats.deleteForMe(received)
    await chats.clear(ana.jid)
    await chats.delete(ana.jid)

    const types = [
      ...['muted', 'muted', 'unmuted', 'pinned', 'unarchived', 'unpinned', 'archived', 'unpinned'],
      ...['unarchived', 'unread', 'read', 'messageStarred', 'messageUnstarred', 'messageDeleted'],
      ...['cleared', 'deleted']
    ]
    const changes: ChatChange[] = []
    for (let index = 0; index < types.length; index++) changes.push(await phone.next('chat'))
    // The phone receives them in the order of each collection.
    assert.deepEqual(changes.map(({ type }) => type).sort(), [...types].sort())
    assert.ok(changes.every(({ chat, isInitial }) => chat === ana.jid && !isInitial))
    const [hour, forever] = changes.filter(change => change.type === 'muted')
    assert.ok(Math.abs(hour.until!.getTime() - Date.now() - 3_600_000) < 60_000)
    assert.equal(forever.until, undefined)
    const starred = changes.find(change => 'target' in change)
    assert.equal(starred?.type, 'messageStarred')
    assert.deepEqual(starred.target, {
      id: message.id,
      chat: ana.jid,
      fromMe: false,
      sender: { jid: ana.jid }
    })

    await until(() => desk.events.chat?.length === types.length)
    assert.equal(bot.events.chat, undefined, 'its own changes are not news')
    assert.deepEqual([...bot.errors, ...desk.errors], [])
  })
}

test('waits for the keys of the phone, which arrive a moment after linking', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone, { store: slowStore(memoryStore()) })
  await bot.chats.mute(ana.jid)
  const { chat, type } = await phone.next('chat')
  assert.deepEqual([chat, type], [ana.jid, 'muted'])
})

test('names the author of a message of a group', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  const group = server.group('Team', [ana, phone])
  await settle(bot)
  await ana.send(group, 'hola')
  const theirs = await bot.event('message')
  const mine = await bot.messenger.send(group.jid, 'qué tal')

  await bot.chats.star(theirs)
  await bot.chats.star(mine)
  const targets = [await phone.next('chat'), await phone.next('chat')].map(change => {
    assert.equal(change.type, 'messageStarred')
    return change.type === 'messageStarred' && change.target
  })
  assert.deepEqual(targets, [
    { id: theirs.id, chat: group.jid, fromMe: false, sender: { jid: ana.jid } },
    { id: mine.id, chat: group.jid, fromMe: true, sender: { jid: phone.jid } }
  ])
  const { id } = theirs
  await assert.rejects(bot.chats.star({ id, chat: group.jid, fromMe: false }), {
    code: 'INVALID_ARGUMENT'
  })
})

test('two devices that change the same thing at once end up equal', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  const desk = await startBot(context, server, phone)
  await settle(bot)
  await settle(desk)
  await Promise.all([
    bot.chats.pin(ana.jid),
    desk.chats.unpin(ana.jid),
    phone.chats.pin(ana.jid),
    bot.chats.archive(ana.jid),
    desk.chats.markUnread(ana.jid)
  ])
  const versionOf = async (one: Bot) =>
    (await one.session.storage.read('app-state', 'regular_low'))?.toString('hex')
  await until(() => desk.events.chat !== undefined && bot.events.chat !== undefined)
  while ((await versionOf(bot)) !== (await versionOf(desk))) {
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.deepEqual([...bot.errors, ...desk.errors], [])
})

test('catches up after being away, also as a new process', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const store = memoryStore()
  const bot = await startBot(context, server, phone, { store })
  await settle(bot)
  await bot.session.stop()
  const people = Array.from({ length: 50 }, (_, index) => server.phone(`52155501${index + 10}`))
  for (const [index, { jid }] of people.entries()) await phone.contacts.save(jid, `Person ${index}`)
  await phone.contacts.forget(people[0].jid)

  const again = await restartBot(context, server, phone, { store })
  await until(() => again.events.contact?.length === 51)
  const names = again.events.contact!.map(change => change.type === 'name' && change.name)
  assert.deepEqual(names.slice(0, 2), ['Person 0', 'Person 1'])
  assert.equal(names.at(-1), undefined, 'the last change says that they are not a contact')
  assert.ok(again.events.contact!.every(change => change.type === 'name' && !change.isInitial))
  assert.deepEqual([...bot.errors, ...again.errors], [])
})

test('asks the phone for the keys that it does not have', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const store = memoryStore()
  const bot = await startBot(context, server, phone, { store })
  await settle(bot)
  await bot.session.stop()
  // The phone could start using a new key, but losing the one that there was is the same.
  await store.commit('main', [
    { collection: 'app-state-key', id: '000000000001', value: undefined },
    { collection: 'app-state-key', id: '000000000000', value: Buffer.alloc(32) }
  ])
  await phone.chats.pin(ana.jid)
  const again = await restartBot(context, server, phone, { store })
  assert.equal((await again.event('chat')).type, 'pinned')
  assert.deepEqual(again.errors, [])
})

test('changes the name of the account', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001', { name: 'Tienda' })
  const ana = server.phone('5215550002')
  const store = memoryStore()
  const bot = await startBot(context, server, phone, { store })
  await settle(bot)

  await bot.profile.setName('Tienda @centro')
  await until(() => phone.name === 'Tienda @centro')
  await bot.messenger.send(ana.jid, 'hola')
  assert.equal((await ana.next('message')).sender.name, 'Tienda centro')

  await phone.setName('Tienda norte')
  await until(() => bot.session.account.name === 'Tienda norte')
  await bot.session.stop()
  const again = await restartBot(context, server, phone, { store })
  await again.messenger.send(ana.jid, 'hola otra vez')
  assert.equal((await ana.next('message')).sender.name, 'Tienda norte')
})

test('keeps contacts by phone number', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  await settle(bot)
  await bot.contacts.lookup([ana.number])
  await bot.contacts.save(ana.lid, 'Ana Ruiz')
  const { person, ...change } = await phone.next('contact')
  assert.deepEqual(change, { type: 'name', name: 'Ana Ruiz', isInitial: false })
  assert.equal(person.jid, ana.jid)
  await bot.contacts.forget(ana.jid)
  assert.equal((await phone.next('contact')).type, 'name')
  await assert.rejects(bot.contacts.save('123456789012345@lid', 'Nadie'), {
    code: 'INVALID_ARGUMENT'
  })
})

test('keeps contacts that hide their phone number', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002', { username: 'ana.lopez' })
  const bot = await startBot(context, server, phone)
  await settle(bot)
  await bot.contacts.save(ana.lid, 'Ana Ruiz')
  const saved = await phone.next('contact')
  assert.ok(saved.type === 'name')
  assert.deepEqual(
    [saved.person.jid, saved.person.username, saved.name],
    [ana.lid, 'ana.lopez', 'Ana Ruiz']
  )
  await bot.contacts.forget(ana.lid)
  const forgotten = await phone.next('contact')
  assert.ok(forgotten.type === 'name')
  assert.deepEqual([forgotten.person.jid, forgotten.name], [ana.lid, undefined])
})

test('changes how long the messages of a chat last', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  const group = server.group('Team', [phone, ana])
  await bot.chats.setTimer(ana.jid, 86_400)
  assert.equal((await ana.next('disappearingTimer')).seconds, 86_400)
  await bot.chats.setTimer(group.jid, 604_800)
  assert.equal(group.settings.expiresIn, 604_800)
})
