import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { memoryStore } from '../../src/store/memory.ts'
import { restartBot, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'
import type { MockGroup } from '../../src/testing/group.ts'
import type { MockPhone } from '../../src/testing/phone.ts'

interface Scene {
  ana: MockPhone
  leo: MockPhone
  bot: Bot
  group: MockGroup
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const [ana, leo] = [server.phone('5215550002'), server.phone('5215550003')]
  const bot = await startBot(context, server, server.phone('5215550001'))
  return { ana, leo, bot, group: server.group('Team', [ana, leo, bot.phone]) }
}

test('reacts to messages and learns about the reactions of others', async context => {
  const { ana, leo, bot, group } = await startScene(context)
  const mine = await bot.messenger.send(ana.jid, 'hola')
  await ana.react(await ana.next('message'), '👍')
  const reaction = await bot.event('reaction')
  assert.equal(reaction.emoji, '👍')
  assert.equal(reaction.chat, ana.jid)
  assert.equal(reaction.sender.jid, ana.jid)
  assert.equal(reaction.fromMe, false)
  assert.deepEqual(reaction.target, {
    id: mine.id,
    chat: ana.jid,
    fromMe: true,
    sender: { jid: bot.phone.jid }
  })

  const theirs = await ana.send(group, 'en el grupo')
  const received = await bot.event('message')
  await received.react('🔥')
  await received.react('')
  for (const phone of [ana, leo]) {
    const added = await phone.next('reaction')
    assert.equal(added.emoji, '🔥')
    assert.equal(added.sender.jid, bot.phone.jid)
    assert.deepEqual(added.target, {
      id: theirs.id,
      chat: group.jid,
      fromMe: phone === ana,
      sender: { jid: ana.jid }
    })
    assert.equal((await phone.next('reaction')).emoji, undefined)
  }
})

test('edits texts and captions', async context => {
  const { ana, bot, group } = await startScene(context)
  const sent = await ana.send(bot.phone, 'hola mudo')
  await ana.edit(sent, 'hola mundo')
  const edit = await bot.event('edit')
  assert.equal(edit.text, 'hola mundo')
  assert.equal(edit.target.id, sent.id)
  assert.equal(edit.target.fromMe, false)
  assert.equal(edit.sender.jid, ana.jid)

  const mine = await bot.messenger.send(group.jid, 'uno')
  await mine.edit({ text: 'para @5215550002', mentions: ['5215550002'] })
  const seen = await ana.next('edit')
  assert.equal(seen.chat, group.jid)
  assert.equal(seen.target.id, mine.id)
  assert.equal(seen.target.sender?.jid, bot.phone.jid)
  assert.equal(seen.text, `para @${ana.lid.slice(0, -4)}`)

  const image = { url: 'https://mmg.whatsapp.net/x', mimetype: 'image/jpeg', caption: 'antes' }
  const photo = await bot.messenger.send(ana.jid, { raw: { imageMessage: image } })
  await photo.edit('después')
  const caption = await ana.next('edit')
  assert.equal(caption.text, 'después')
  assert.equal(caption.content.type, 'image')
  assert.equal(caption.raw.imageMessage?.url, image.url)

  const [received] = bot.events.message!
  await assert.rejects(received.edit('no es mío'), { code: 'INVALID_ARGUMENT' })
})

test('deletes messages, also those of others in a group', async context => {
  const { ana, leo, bot, group } = await startScene(context)
  const mine = await bot.messenger.send(ana.jid, 'ups')
  await mine.delete()
  const deletion = await ana.next('delete')
  assert.equal(deletion.target.id, mine.id)
  assert.equal(deletion.sender.jid, bot.phone.jid)

  const spam = await leo.send(group, 'spam')
  await (await bot.event('message')).delete()
  const seen = await ana.next('delete')
  assert.equal(seen.target.id, spam.id)
  assert.equal(seen.target.sender?.jid, leo.jid)
  assert.equal(seen.sender.jid, bot.phone.jid)
})

test('pins messages', async context => {
  const { ana, bot, group } = await startScene(context)
  const mine = await bot.messenger.send(group.jid, 'reglas')
  await mine.pin()
  await mine.unpin()
  const pinned = await ana.next('pin')
  assert.deepEqual([pinned.pinned, pinned.target.id], [true, mine.id])
  assert.equal((await ana.next('pin')).pinned, false)
})

test('counts the votes of a poll, and votes in those of others', async context => {
  const { ana, leo, bot, group } = await startScene(context)
  const question = { question: '¿Cuándo?', options: ['lunes', 'martes'], selectable: 1 }
  for (const chat of [ana, group]) {
    const poll = await bot.messenger.send(chat.jid, { poll: question })
    assert.deepEqual(poll.content, { type: 'poll', ...question })
    const received = await ana.next('message')
    await received.vote(['martes'])
    await received.vote([])
    const index = chat === ana ? 0 : 2
    const vote = await bot.event('pollVote', index)
    assert.deepEqual(vote.options, ['martes'])
    assert.equal(vote.target.id, poll.id)
    assert.equal(vote.target.fromMe, true)
    assert.equal(vote.sender.jid, ana.jid)
    assert.deepEqual((await bot.event('pollVote', index + 1)).options, [])
  }

  const poll = await ana.send(group, { poll: { ...question, selectable: 0 } })
  const received = await bot.event('message')
  await received.vote(['lunes', 'martes'])
  for (const phone of [ana, leo]) {
    if (phone === leo) await leo.next('pollVote').then(() => leo.next('pollVote'))
    const vote = await phone.next('pollVote')
    assert.equal(vote.target.id, poll.id)
    assert.deepEqual(vote.options, ['lunes', 'martes'])
    assert.equal(vote.sender.jid, bot.phone.jid)
  }
  await assert.rejects(received.vote(['nunca']), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(bot.messenger.vote({ ...poll, id: 'other' }, []), { code: 'SEND_FAILED' })
})

test('reads who comes to an event', async context => {
  const { ana, bot } = await startScene(context)
  const startsAt = new Date(1_800_000_000_000)
  const event = await bot.messenger.send(ana.jid, { event: { name: 'Cena', startsAt } })
  const received = await ana.next('message')
  assert.equal(received.content.type, 'event')
  assert.deepEqual(received.content.type === 'event' && received.content.startsAt, startsAt)
  await ana.answerEvent(received, 'maybe', 2)
  const response = await bot.event('eventResponse')
  assert.equal(response.response, 'maybe')
  assert.equal(response.extraGuests, 2)
  assert.equal(response.target.id, event.id)
  assert.equal(response.sender.jid, ana.jid)
})

test('announces the timer of disappearing messages, and keeps it in the answers', async context => {
  const { ana, bot } = await startScene(context)
  await ana.send(bot.phone, { raw: { protocolMessage: { type: 3, ephemeralExpiration: 86_400 } } })
  const timer = await bot.event('disappearingTimer')
  assert.equal(timer.seconds, 86_400)
  assert.equal(timer.sender.jid, ana.jid)
  await ana.send(bot.phone, 'se borra', { expiresIn: 86_400 })
  const received = await bot.event('message')
  assert.equal(received.expiresIn, 86_400)
  await received.reply('yo también')
  assert.equal((await ana.next('message')).expiresIn, 86_400)
})

test('remembers the timer of a chat after a restart', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await ana.send(phone, 'antes de vincular', { expiresIn: 86_400 })
  await phone.next('message')
  const store = memoryStore()
  const first = await startBot(context, server, phone, { store })
  await until(() => first.past.length === 1)
  await first.session.stop()

  const second = await restartBot(context, server, phone, { store })
  const sent = await second.messenger.send(ana.jid, 'hola')
  assert.equal(sent.expiresIn, 86_400)
  await second.messenger.setTimer(ana.jid, 0)
  await second.session.stop()
  const third = await restartBot(context, server, phone, { store })
  assert.equal((await third.messenger.send(ana.jid, 'se queda')).expiresIn, undefined)
})
