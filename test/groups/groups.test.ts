import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { GroupChange } from '../../src/groups/events.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

interface Scene {
  server: MockServer
  ana: MockPhone
  leo: MockPhone
  bot: Bot
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002', { name: 'Ana' }), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  return { server, ana, leo, bot }
}

/** The change number `index`, checking that it is of the expected type. */
async function change<Type extends GroupChange['type']>(
  bot: Bot,
  index: number,
  type: Type
): Promise<GroupChange & { type: Type }> {
  const event = await bot.event('group', index)
  assert.equal(event.type, type)
  return event as GroupChange & { type: Type }
}

test('creates a group and manages its members', async context => {
  const { server, ana, leo, bot } = await startScene(context)
  const eve = server.phone('5215550004')
  eve.privacy.set('groupadd', 'contacts')
  const group = await bot.groups.create('Team', [ana.jid, '+52 1 555 0004'], {
    description: 'Para trabajar',
    onlyAdminsSend: true,
    expiresIn: 86_400
  })
  assert.equal(group.subject, 'Team')
  assert.equal(group.description, 'Para trabajar')
  assert.deepEqual(
    group.members.map(({ jid, role }) => [jid, role]),
    [
      [bot.phone.jid, 'owner'],
      [ana.jid, 'member']
    ]
  )
  assert.equal(group.owner?.jid, bot.phone.jid)
  assert.equal(group.size, 2)
  assert.deepEqual(
    [group.onlyAdminsSend, group.onlyAdminsEdit, group.onlyAdminsAdd, group.approveMembers],
    [true, false, false, false]
  )
  assert.equal(group.expiresIn, 86_400)
  assert.equal((await change(bot, 0, 'joined')).info.jid, group.jid)

  const results = await bot.groups.add(group.jid, [leo.jid, eve.jid, ana.jid, '5215559999'])
  assert.deepEqual(
    results.map(({ person, error }) => [person.jid, error]),
    [
      [leo.jid, undefined],
      [eve.jid, 403],
      [ana.jid, 409],
      ['5215559999@s.whatsapp.net', 404]
    ]
  )
  assert.ok(results[1].invite)
  assert.deepEqual(
    (await change(bot, 1, 'added')).members.map(({ jid }) => jid),
    [leo.jid]
  )

  await bot.groups.promote(group.jid, [ana.jid])
  await bot.groups.demote(group.jid, [ana.jid])
  assert.equal((await change(bot, 2, 'promoted')).author?.jid, bot.phone.jid)
  await change(bot, 3, 'demoted')
  await bot.groups.remove(group.jid, [ana.jid])
  assert.equal((await change(bot, 4, 'removed')).members[0].phone, '5215550002')
  const now = await bot.groups.get(group.jid)
  assert.deepEqual(
    now.members.map(({ jid }) => jid),
    [bot.phone.jid, leo.jid]
  )

  await bot.messenger.send(group.jid, 'hola')
  const received = await leo.next('message')
  assert.equal(received.expiresIn, 86_400, 'messages follow the timer of the group')
  await assert.rejects(ana.next('message', 30), { code: 'QUERY_TIMEOUT' })
  await bot.groups.leave(group.jid)
  await assert.rejects(bot.groups.get(group.jid), { status: 403 })
  assert.deepEqual(bot.errors, [])
})

test('changes the details of a group', async context => {
  const { server, ana, bot } = await startScene(context)
  const group = server.group('Team', [bot.phone, ana], { description: 'uno' })
  await bot.groups.update(group.jid, {
    subject: 'Equipo',
    description: 'dos',
    onlyAdminsSend: true,
    onlyAdminsEdit: true,
    onlyAdminsAdd: true,
    approveMembers: true,
    expiresIn: 604_800
  })
  const info = await bot.groups.get(group.jid)
  assert.deepEqual(
    [info.subject, info.description, info.onlyAdminsSend, info.onlyAdminsEdit],
    ['Equipo', 'dos', true, true]
  )
  assert.deepEqual([info.onlyAdminsAdd, info.approveMembers, info.expiresIn], [true, true, 604_800])
  const changes: unknown[] = []
  for (let index = 0; index < 7; index++)
    changes.push((await change(bot, index, 'updated')).changes)
  assert.deepEqual(changes, [
    { subject: 'Equipo' },
    { description: 'dos' },
    { onlyAdminsSend: true },
    { onlyAdminsEdit: true },
    { onlyAdminsAdd: true },
    { approveMembers: true },
    { expiresIn: 604_800 }
  ])
  await bot.groups.update(group.jid, { description: '', onlyAdminsSend: false, expiresIn: 0 })
  assert.equal((await bot.groups.get(group.jid)).description, undefined)
  assert.equal(group.settings.onlyAdminsSend, false)
  assert.equal(group.settings.expiresIn, 0)

  const foreign = server.group('Otros', [ana, bot.phone])
  await assert.rejects(bot.groups.update(foreign.jid, { subject: 'x' }), { status: 403 })
})

test('follows what others do in a group', async context => {
  const { server, ana, leo, bot } = await startScene(context)
  const eve = server.phone('5215550004')
  const group = server.group('Team', [ana, bot.phone])
  await bot.messenger.send(group.jid, 'uno')
  assert.equal((await bot.directory.of(group.jid)).members.length, 2)

  group.add([leo, eve], ana)
  const added = await change(bot, 0, 'added')
  assert.equal(added.group, group.jid)
  assert.equal(added.author?.name, 'Ana')
  assert.deepEqual(
    added.members.map(({ phone }) => phone),
    ['5215550003', '5215550004']
  )
  await bot.messenger.send(group.jid, 'dos')
  assert.equal((await leo.next('message')).text, 'dos')

  group.remove([eve])
  assert.deepEqual((await change(bot, 1, 'left')).members[0].jid, eve.jid)
  group.rename('Equipo', ana)
  assert.deepEqual((await change(bot, 2, 'updated')).changes, { subject: 'Equipo' })
  group.describeAs('', ana)
  assert.deepEqual((await change(bot, 3, 'updated')).changes, { description: '' })
  group.renewInvite(ana)
  assert.equal((await change(bot, 4, 'inviteChanged')).code, group.inviteCode)
  group.change({ expiresIn: 60 }, ana)
  await change(bot, 5, 'updated')
  await bot.messenger.send(group.jid, 'tres')
  const seen = [await ana.next('message'), await ana.next('message'), await ana.next('message')]
  assert.deepEqual(
    seen.map(({ text, expiresIn }) => [text, expiresIn]),
    [
      ['uno', undefined],
      ['dos', undefined],
      ['tres', 60]
    ]
  )

  group.remove([bot.phone], ana)
  await change(bot, 6, 'removed')
  await assert.rejects(bot.messenger.send(group.jid, 'ya no'), { code: 'SEND_FAILED' })
  group.add([bot.phone], ana)
  assert.equal((await change(bot, 7, 'joined')).info.members.length, 3)
  await bot.messenger.send(group.jid, 'de vuelta')
  assert.equal((await ana.next('message')).text, 'de vuelta')
  group.delete(ana)
  await change(bot, 8, 'deleted')
  assert.deepEqual(bot.errors, [])
})

test('joins groups with links and invitations, and lets others in', async context => {
  const { server, ana, leo, bot } = await startScene(context)
  const open = server.group('Abierto', [ana, leo])
  const link = `https://chat.whatsapp.com/${open.inviteCode}?mode=ac_t`
  const preview = await bot.groups.preview(link)
  assert.deepEqual([preview.subject, preview.size, preview.members], ['Abierto', 2, []])
  assert.deepEqual(await bot.groups.join(link), { group: open.jid, pending: false })
  assert.ok(open.members.has(bot.phone))
  await assert.rejects(bot.groups.join('chat.whatsapp.com/xxxx'), { status: 406 })
  await assert.rejects(bot.groups.join('hola mundo'), { code: 'INVALID_ARGUMENT' })

  const closed = server.group('Cerrado', [ana], { settings: { approveMembers: true } })
  const pending = await bot.groups.join(closed.inviteCode)
  assert.deepEqual(pending, { group: closed.jid, pending: true })
  assert.ok(closed.requests.has(bot.phone))

  const invite = { name: 'Cerrado', code: closed.inviteCode, expiresAt: new Date(2e12) }
  await ana.send(bot.phone, { invite: { ...invite, group: closed.jid } })
  const { content, sender } = await bot.event('message')
  assert.ok(content.type === 'groupInvite')
  await bot.groups.acceptInvite(content, sender.jid)
  assert.ok(closed.members.has(bot.phone))

  const mine = server.group('Mío', [bot.phone], { settings: { approveMembers: true } })
  const before = await bot.groups.inviteLink(mine.jid)
  assert.equal(before, `https://chat.whatsapp.com/${mine.inviteCode}`)
  assert.notEqual(await bot.groups.revokeInviteLink(mine.jid), before)
  mine.requestToJoin(ana)
  mine.requestToJoin(leo)
  await until(() => bot.events.group!.some(({ type }) => type === 'requested'))
  const requests = await bot.groups.requests(mine.jid)
  assert.deepEqual(
    requests.map(({ person }) => person.jid),
    [ana.jid, leo.jid]
  )
  assert.equal((await bot.groups.approve(mine.jid, [ana.jid]))[0].error, undefined)
  assert.equal((await bot.groups.reject(mine.jid, [leo.jid, '5215559999']))[1].error, 404)
  assert.deepEqual([...mine.members], [bot.phone, ana])
  assert.deepEqual(bot.errors, [])
})

test('asks who is in a group once, however many messages need it', async context => {
  const { server, ana, leo, bot } = await startScene(context)
  const group = server.group('Team', [ana, leo, bot.phone])
  const asked: string[] = []
  const { query } = bot.session
  bot.session.query = request => {
    asked.push(request.xmlns)
    return query.call(bot.session, request)
  }
  await Promise.all(['1', '2', '3'].map(text => bot.messenger.send(group.jid, text)))
  assert.equal(asked.filter(xmlns => xmlns === 'w:g2').length, 1)
  bot.directory.clear()
  await bot.messenger.send(group.jid, '4')
  assert.equal(asked.filter(xmlns => xmlns === 'w:g2').length, 2)

  // Nobody notified this change, but the answer of the server says that the list is another.
  group.members.delete(leo)
  await bot.messenger.send(group.jid, '5')
  await bot.messenger.send(group.jid, '6')
  assert.equal(asked.filter(xmlns => xmlns === 'w:g2').length, 3)
  assert.deepEqual(
    (await bot.groups.list()).map(({ jid }) => jid),
    [group.jid]
  )
})

test('groups several groups in a community', async context => {
  const { server, ana, leo, bot } = await startScene(context)
  const community = await bot.communities.create('Barrio', { description: 'Vecinos' })
  assert.deepEqual([community.isCommunity, community.description], [true, 'Vecinos'])
  const [announcements] = await bot.communities.groups(community.jid)
  assert.equal(announcements.isAnnouncements, true)
  const inside = await bot.groups.create('Fútbol', [ana.jid], { community: community.jid })
  assert.equal(inside.community, community.jid)
  const other = server.group('Cine', [bot.phone, leo])
  await bot.communities.addGroups(community.jid, [other.jid])
  assert.deepEqual(
    (await bot.communities.groups(community.jid)).map(({ subject }) => subject),
    ['Barrio', 'Fútbol', 'Cine']
  )
  assert.deepEqual((await bot.communities.members(community.jid)).map(({ jid }) => jid).sort(), [
    bot.phone.jid,
    ana.jid,
    leo.jid
  ])
  await bot.communities.removeGroups(community.jid, [other.jid])
  assert.equal((await bot.communities.groups(community.jid)).length, 2)

  // Reactions to announcements are encrypted, because members do not know who else is there.
  const board = server.findGroup(announcements.jid)!
  board.add([ana], bot.phone)
  const messageContextInfo = { messageSecret: Buffer.alloc(32, 7) }
  await ana.send(board, { raw: { conversation: 'fiesta', messageContextInfo } })
  await (await bot.event('message')).react('🎉')
  const reaction = await ana.next('reaction')
  assert.deepEqual([reaction.emoji, reaction.sender.jid], ['🎉', bot.phone.jid])

  await bot.communities.deactivate(community.jid)
  assert.deepEqual(bot.errors, [])
})
