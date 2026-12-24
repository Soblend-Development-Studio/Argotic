import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SERVER_JID } from '../../src/binary/jid.ts'
import { node } from '../../src/binary/node.ts'
import type { GroupChange } from '../../src/groups/events.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex')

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

test('tells whether somebody is online or writing', async context => {
  const { server, ana, bot } = await startScene(context)
  const group = server.group('Equipo', [ana, bot.phone])
  await bot.presence.subscribe(ana.jid)
  assert.equal((await bot.event('presence')).state, 'offline')
  ana.presence.setOnline(true)
  await ana.presence.typing(bot.phone.jid)
  await ana.presence.recording(group.jid)
  await ana.presence.idle(group.jid)
  ana.presence.setOnline(false)
  await bot.event('presence', 5)
  assert.deepEqual(
    bot.events.presence!.slice(1).map(({ chat, sender, state }) => [chat, sender.jid, state]),
    [
      [ana.jid, ana.jid, 'online'],
      [ana.jid, ana.jid, 'typing'],
      [group.jid, ana.jid, 'recording'],
      [group.jid, ana.jid, 'paused'],
      [ana.jid, ana.jid, 'offline']
    ]
  )
  const { lastSeen } = bot.events.presence!.at(-1)!
  assert.ok(Math.abs(lastSeen!.getTime() - Date.now()) < 5000)
})

test('shows whether this account is online or writing', async context => {
  const { ana, bot } = await startScene(context)
  await ana.presence.subscribe(bot.phone.jid)
  assert.equal((await ana.next('presence')).state, 'offline')
  bot.presence.setOnline(true)
  assert.equal((await ana.next('presence')).state, 'online')
  await bot.presence.typing(ana.jid)
  const typing = await ana.next('presence')
  assert.deepEqual([typing.state, typing.sender.jid], ['typing', bot.phone.jid])
  await bot.session.stop()
  assert.equal((await ana.next('presence')).state, 'offline')
})

test('changes the privacy settings', async context => {
  const { server, bot } = await startScene(context)
  const { groups, readReceipts } = await bot.privacy.get()
  assert.deepEqual([groups, readReceipts], ['all', true])
  await bot.privacy.update({
    groups: 'contactsExcept',
    readReceipts: false,
    online: 'sameAsLastSeen'
  })
  await bot.privacy.setDefaultTimer(86_400)
  const { phone } = bot
  assert.equal(phone.privacy.get('groupadd'), 'contact_blacklist')
  assert.equal(phone.privacy.get('online'), 'match_last_seen')
  assert.equal(phone.defaultTimer, 86_400)
  const changed = await bot.privacy.get()
  assert.deepEqual([changed.groups, changed.readReceipts], ['contactsExcept', false])

  phone.privacy.set('last', 'none')
  const notice = server.notification('account_sync', SERVER_JID, [node('privacy')])
  phone.devices.get(1)!.deliver(notice)
  await until(() => phone.devices.get(1)!.unacknowledged.size === 0)
  assert.equal((await bot.privacy.get()).lastSeen, 'nobody')
})

test('blocks people', async context => {
  const { ana, bot } = await startScene(context)
  await bot.blocklist.add(ana.jid)
  assert.deepEqual(
    (await bot.blocklist.list()).map(({ jid }) => jid),
    [ana.jid]
  )
  await ana.send(bot.phone, 'no llega')
  ana.call(bot.phone)
  await bot.blocklist.remove(ana.jid)
  assert.deepEqual(await bot.blocklist.list(), [])
  await ana.send(bot.phone, 'llega')
  assert.equal((await bot.event('message')).text, 'llega')
  assert.equal(bot.events.call, undefined)
})

test('changes the description and the picture of the account', async context => {
  const { server, ana, bot } = await startScene(context)
  await bot.profile.setAbout('Respondo de 9 a 18 h')
  assert.equal(bot.phone.about, 'Respondo de 9 a 18 h')
  await bot.profile.setAbout('')
  assert.equal(bot.phone.about, '')

  assert.equal(await bot.profile.picture(bot.phone.jid), undefined)
  await bot.profile.setPicture(JPEG)
  assert.equal((await bot.profile.picture(bot.phone.jid))?.id, bot.phone.picture)
  await bot.profile.removePicture()
  assert.equal(bot.phone.picture, undefined)
  const png = Buffer.from('89504e47', 'hex')
  await assert.rejects(bot.profile.setPicture(png), { code: 'QUERY_FAILED', status: 406 })

  const group = server.group('Equipo', [bot.phone, ana])
  await bot.profile.setPicture(JPEG, group.jid)
  assert.equal((await bot.profile.picture(group.jid))?.id, group.picture)
  group.changePicture(false, ana)
  const isRemoval = (change: GroupChange) => change.type === 'pictureChanged' && change.isRemoved
  await until(() => bot.events.group?.some(isRemoval) === true)
  const removal = bot.events.group!.find(isRemoval)!
  assert.deepEqual([removal.group, removal.author?.lid], [group.jid, ana.lid])
})

test('tells what others change in their profile', async context => {
  const { ana, bot } = await startScene(context)
  ana.setAbout('De vacaciones')
  ana.changePicture(true)
  await bot.event('contact', 1)
  const [about, picture] = bot.events.contact!
  assert.ok(about.type === 'about' && picture.type === 'picture')
  assert.deepEqual([about.person.jid, about.about], [ana.jid, 'De vacaciones'])
  assert.deepEqual([picture.person.jid, picture.isRemoved], [ana.jid, false])
  assert.equal((await bot.profile.picture(ana.jid, { preview: true }))?.id, ana.picture)
  ana.privacy.set('profile', 'none')
  assert.equal(await bot.profile.picture(ana.jid), undefined)
})

test('looks people up', async context => {
  const { server, ana, bot } = await startScene(context)
  const shop = server.phone('5215550003', { name: 'Tienda' })
  shop.business = {
    name: 'Tienda, S. A.',
    address: 'Calle 1',
    websites: ['https://example.com'],
    categories: ['Zapatería'],
    hours: { timeZone: 'America/Mexico_City', days: [{ day: 'mon', opens: 540, closes: 1080 }] }
  }
  const found = await bot.contacts.lookup(['+52 1 555 0002', '5215550009', shop.jid])
  assert.deepEqual(
    found.map(({ phone, person, businessName }) => [phone, person?.jid, businessName]),
    [
      ['+52 1 555 0002', ana.jid, undefined],
      ['5215550009', undefined, undefined],
      [shop.jid, shop.jid, 'Tienda, S. A.']
    ]
  )

  ana.changePicture(true)
  shop.privacy.set('status', 'none')
  const [one, two] = await bot.contacts.info([ana.jid, shop.lid])
  assert.deepEqual([one.person.jid, one.person.lid], [ana.jid, ana.lid])
  assert.deepEqual([one.about, one.pictureId, one.devices], [ana.about, ana.picture, 1])
  assert.deepEqual(
    [two.person.jid, two.about, two.businessName],
    [shop.jid, undefined, 'Tienda, S. A.']
  )

  const profile = await bot.contacts.businessProfile(shop.jid)
  assert.deepEqual(profile, {
    person: two.person,
    address: 'Calle 1',
    description: undefined,
    email: undefined,
    websites: ['https://example.com'],
    categories: ['Zapatería'],
    timeZone: 'America/Mexico_City',
    hours: [{ day: 'mon', mode: 'hours', opens: 540, closes: 1080 }]
  })
  assert.equal(await bot.contacts.businessProfile(ana.jid), undefined)
})

test('tells about calls and rejects them', async context => {
  const { ana, bot } = await startScene(context)
  const id = ana.call(bot.phone, { video: true })
  const call = await bot.event('call')
  assert.deepEqual(
    [call.id, call.caller.jid, call.state, call.isVideo, call.group],
    [id, ana.jid, 'ringing', true, undefined]
  )
  await call.reject()
  const answer = await ana.next('call')
  assert.deepEqual([answer.id, answer.state], [id, 'rejected'])
  // Receipts about a call are not about any message.
  const [device] = bot.phone.devices.values()
  const offer = node('offer', { 'call-id': id, 'call-creator': ana.lid })
  device.deliver(node('receipt', { id: 'A1', from: ana.lid, t: '1700000000' }, [offer]))
  ana.hangUp(bot.phone, id)
  assert.equal((await bot.event('call', 1)).state, 'ended')
  assert.equal(bot.events.receipt, undefined)
})
