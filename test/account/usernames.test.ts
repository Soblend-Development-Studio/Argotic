import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { childrenOf, type BinaryNode } from '../../src/binary/node.ts'
import { memoryStore } from '../../src/store/memory.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { restartBot, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

interface Scene {
  server: MockServer
  /** Nobody sees her number, because she has a username. */
  ana: MockPhone
  bot: Bot
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana', username: 'ana.lopez' })
  const bot = await startBot(context, server, server.phone('5215550001'))
  return { server, ana, bot }
}

/** Collects what a client asks from now on. */
function recordQueries({ session }: Bot): BinaryNode[] {
  const asked: BinaryNode[] = []
  const { query } = session
  session.query = request => {
    asked.push(...childrenOf({ tag: request.xmlns, attrs: {}, content: request.content }))
    return query.call(session, request)
  }
  return asked
}

test('knows by their username people who hide their number', async context => {
  const { ana, bot } = await startScene(context)
  await ana.send(bot.phone, 'hola')
  const message = await bot.event('message')
  assert.equal(message.chat, ana.lid)
  assert.deepEqual(message.sender, {
    jid: ana.lid,
    phone: undefined,
    lid: ana.lid,
    username: 'ana.lopez',
    name: 'Ana'
  })
  await message.reply('qué tal')
  assert.equal((await ana.next('message')).text, 'qué tal')
  await bot.phone.send(ana, 'desde el teléfono')
  assert.equal((await bot.event('message', 1)).chat, ana.lid)
  assert.deepEqual(bot.errors, [])
})

test('forgets the username of whoever stops having one', async context => {
  const { ana, bot } = await startScene(context)
  await ana.send(bot.phone, 'hola')
  await bot.event('message')
  ana.username = 'ana.l'
  await ana.send(bot.phone, 'otro nombre')
  assert.equal((await bot.event('message', 1)).sender.username, 'ana.l')
  ana.username = undefined
  await ana.send(bot.phone, 'ninguno')
  const { jid, phone, username } = (await bot.event('message', 2)).sender
  assert.deepEqual([jid, phone, username], [ana.jid, ana.number, undefined])
})

test('takes into a group people who hide their number', async context => {
  const { server, ana, bot } = await startScene(context)
  await ana.send(bot.phone, 'hola')
  const { sender } = await bot.event('message')
  const asked = recordQueries(bot)
  const group = await bot.groups.create('Equipo', [sender.jid])
  assert.deepEqual(
    group.members.map(({ jid, phone, username, role }) => [jid, phone, username, role]),
    [
      [bot.phone.jid, bot.phone.number, undefined, 'owner'],
      [ana.lid, undefined, 'ana.lopez', 'member']
    ]
  )
  assert.ok(!asked.some(({ tag }) => tag === 'usync'), 'the message had already said the username')
  await bot.messenger.send(group.jid, 'bienvenida')
  assert.equal((await ana.next('message')).text, 'bienvenida')
  await ana.send(group.jid, 'gracias')
  assert.equal((await bot.event('message', 1)).sender.username, 'ana.lopez')

  for (const action of ['promote', 'demote', 'remove', 'add'] as const) {
    const [{ person, error }] = await bot.groups[action](group.jid, [sender.jid])
    assert.deepEqual([action, person.username, error], [action, 'ana.lopez', undefined])
  }
  assert.ok(server.findGroup(group.jid)!.members.has(ana))
  assert.deepEqual(bot.errors, [])
})

test('accepts in a group people who hide their number', async context => {
  const { server, ana, bot } = await startScene(context)
  const group = server.group('Equipo', [bot.phone], { settings: { approveMembers: true } })
  group.requestToJoin(ana)
  const [{ person }] = await bot.groups.requests(group.jid)
  assert.deepEqual([person.jid, person.username], [ana.lid, 'ana.lopez'])
  assert.equal((await bot.groups.approve(group.jid, [person.jid]))[0].error, undefined)
  assert.ok(group.members.has(ana))
})

test('asks for the username that it needs and has not seen', async context => {
  const { server, ana, bot } = await startScene(context)
  const group = await bot.groups.create('Equipo', [ana.lid])
  assert.equal(group.members[1].username, 'ana.lopez')
  const [{ person }] = await bot.contacts.info([ana.lid])
  assert.equal(person.username, 'ana.lopez')

  const leo = server.phone('5215550003')
  await assert.rejects(bot.groups.add(group.jid, [leo.lid]), { code: 'INVALID_ARGUMENT' })
})

test('blocks people by their username, or without knowing who they are', async context => {
  const { server, ana, bot } = await startScene(context)
  await ana.send(bot.phone, 'hola')
  const { sender } = await bot.event('message')
  const leo = server.phone('5215550003')
  const asked = recordQueries(bot)
  await bot.blocklist.add(sender.jid)
  await bot.blocklist.add(leo.lid)
  await bot.blocklist.remove(leo.lid)
  assert.deepEqual(
    asked.filter(({ tag }) => tag === 'item').map(({ attrs }) => ({ ...attrs })),
    [
      { action: 'block', jid: ana.lid, username: 'ana.lopez' },
      { action: 'block', jid: leo.lid, unknown_identifier: 'true' },
      { action: 'unblock', jid: leo.lid }
    ]
  )
  assert.deepEqual(
    (await bot.blocklist.list()).map(({ jid, username }) => [jid, username]),
    [[ana.lid, 'ana.lopez']]
  )
})

test('tells who calls even if they hide their number', async context => {
  const { ana, bot } = await startScene(context)
  ana.call(bot.phone)
  const call = await bot.event('call')
  assert.deepEqual([call.caller.jid, call.caller.username], [ana.lid, 'ana.lopez'])
  await call.reject()
  assert.equal((await ana.next('call')).state, 'rejected')
})

test('learns usernames from the history and remembers them after a restart', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { username: 'ana.lopez' })
  const phone = server.phone('5215550001')
  await ana.send(phone, 'antes de vincular')
  await phone.next('message')
  const store = memoryStore()
  const first = await startBot(context, server, phone, { store })
  await until(() => first.past.length > 0)
  await until(() => phone.devices.get(1)!.unacknowledged.size === 0)
  await first.session.stop()

  const second = await restartBot(context, server, phone, { store })
  const asked = recordQueries(second)
  const group = await second.groups.create('Equipo', [ana.lid])
  assert.equal(group.members[1].username, 'ana.lopez')
  assert.ok(!asked.some(({ tag }) => tag === 'usync'))
})
