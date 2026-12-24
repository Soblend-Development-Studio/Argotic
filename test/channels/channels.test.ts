import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { node } from '../../src/binary/node.ts'
import type { ChannelChange } from '../../src/channels/events.ts'
import { SERVER_JID } from '../../src/binary/jid.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

interface Scene {
  server: MockServer
  ana: MockPhone
  bot: Bot
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001', { name: 'Bot' }))
  return { server, ana, bot }
}

async function change<Type extends ChannelChange['type']>(
  bot: Bot,
  index: number,
  type: Type
): Promise<ChannelChange & { type: Type }> {
  const event = await bot.event('channel', index)
  assert.equal(event.type, type)
  return event as ChannelChange & { type: Type }
}

test('follows channels', async context => {
  const { server, ana, bot } = await startScene(context)
  const news = server.channel('Noticias', ana, { description: 'Cada mañana' })
  const link = `https://whatsapp.com/channel/${news.invite}`
  const info = await bot.channels.get(link)
  assert.deepEqual(info, {
    jid: news.jid,
    name: 'Noticias',
    description: 'Cada mañana',
    createdAt: info.createdAt,
    link,
    followers: 0,
    isVerified: false,
    state: 'active',
    role: 'none',
    isMuted: false,
    picture: undefined
  })
  assert.ok(Math.abs(info.createdAt!.getTime() - Date.now()) < 5000)

  await bot.channels.follow(news.jid)
  assert.equal((await change(bot, 0, 'followed')).info.name, 'Noticias')
  await bot.channels.mute(news.jid)
  assert.equal((await change(bot, 1, 'muted')).isMuted, true)
  const [followed] = await bot.channels.list()
  assert.deepEqual([followed.role, followed.isMuted, followed.followers], ['follower', true, 1])
  await bot.channels.unmute(news.jid)
  await bot.channels.unfollow(news.jid)
  await change(bot, 3, 'unfollowed')
  assert.deepEqual(await bot.channels.list(), [])

  await assert.rejects(bot.channels.get('120363999@newsletter'), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(bot.channels.get(ana.jid), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(bot.channels.delete(news.jid), { status: 403 })
  await assert.rejects(bot.messenger.send(news.jid, 'hola'), { code: 'SEND_FAILED' })
  assert.deepEqual(bot.errors, [])
})

test('publishes in its own channel', async context => {
  const { ana, server, bot } = await startScene(context)
  await bot.channels.acceptTerms()
  const { jid, role } = await bot.channels.create('Noticias', { description: 'Cada mañana' })
  assert.equal(role, 'owner')
  server.findChannel(jid)!.followers.add(ana)
  await bot.channels.update(jid, { name: 'Novedades', reactions: 'basic' })
  assert.equal((await bot.channels.get(jid)).name, 'Novedades')

  const first = await bot.messenger.send(jid, 'uno')
  assert.equal(first.serverId, 101)
  const seen = await ana.next('post')
  assert.deepEqual([seen.text, seen.chat, seen.serverId], ['uno', jid, 101])
  await first.edit('uno, corregido')
  assert.equal((await ana.next('edit')).text, 'uno, corregido')
  await ana.react(seen, '👍')
  await bot.messenger.send(jid, 'dos')
  await bot.messenger.send(jid, 'tres')
  await bot.channels.markViewed(jid, first)

  const posts = await bot.channels.posts(jid)
  assert.deepEqual(
    posts.map(({ message, serverId, views, reactions }) => [
      message?.text,
      serverId,
      views,
      reactions
    ]),
    [
      ['uno, corregido', 101, 1, { '👍': 1 }],
      ['dos', 102, 0, {}],
      ['tres', 103, 0, {}]
    ]
  )
  const older = await bot.channels.posts(jid, { limit: 1, before: 103 })
  assert.deepEqual(
    older.map(({ serverId }) => serverId),
    [102]
  )
  await first.delete()
  assert.equal((await bot.channels.posts(jid)).length, 2)
  await bot.channels.delete(jid)
  await assert.rejects(bot.channels.get(jid), { code: 'INVALID_ARGUMENT' })
  assert.deepEqual(bot.errors, [])
})

test('tells how the numbers of a channel change', async context => {
  const { server, ana, bot } = await startScene(context)
  const news = server.channel('Noticias', ana)
  await bot.channels.follow(news.jid)
  const until300s = await bot.channels.watch(news.jid)
  assert.ok(Math.abs(until300s.getTime() - Date.now() - 300_000) < 5000)
  await ana.send(news, 'uno')
  const post = await bot.event('post')
  await post.react('🎉')
  const activity = await change(bot, 1, 'activity')
  assert.deepEqual(
    activity.posts.map(({ serverId, reactions, message }) => [serverId, reactions, message]),
    [[101, { '🎉': 1 }, undefined]]
  )
  await post.react('')
  assert.deepEqual((await change(bot, 2, 'activity')).posts[0].reactions, {})

  const device = bot.phone.devices.get(1)!
  device.deliver(
    node('notification', { id: '1', type: 'mex', from: SERVER_JID, t: '1700000000' }, [
      node('update', { op_name: 'NotificationNewsletterUpdate' }, '<html>')
    ])
  )
  await until(() => bot.errors.length === 1 && device.unacknowledged.size === 0)
  assert.equal(bot.errors[0].code, 'DECODE_FAILED')
})

test('shares the administration of a channel', async context => {
  const { server, ana, bot } = await startScene(context)
  const { jid } = await bot.channels.create('Noticias')
  const channel = server.findChannel(jid)!
  await bot.channels.inviteAdmin(jid, ana.jid)
  assert.ok(channel.invited.has(ana))
  await bot.channels.revokeAdminInvite(jid, ana.jid)
  assert.equal(channel.invited.size, 0)

  channel.admins.add(ana)
  const followers = await bot.channels.followers(jid)
  assert.deepEqual(
    followers.map(({ person, role }) => [person.jid, person.name, role]),
    [
      [bot.phone.jid, 'Bot', 'owner'],
      [ana.jid, 'Ana', 'admin']
    ]
  )
  await bot.channels.transfer(jid, ana.jid)
  assert.equal(channel.owner, ana)
  await bot.channels.demote(jid, ana.jid)
  assert.equal(channel.admins.has(ana), false)

  const other = server.channel('Deportes', ana)
  other.invited.add(bot.phone)
  await bot.channels.acceptAdminInvite(other.jid)
  await bot.messenger.send(other.jid, 'gol')
  assert.equal((await ana.next('post')).text, 'gol')
})
