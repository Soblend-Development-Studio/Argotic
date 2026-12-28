import assert from 'node:assert/strict'
import { test } from 'node:test'
import { jpeg, mp4 } from '../support/files.ts'
import { startBot } from '../support/messages.ts'
import { startServer } from '../support/session.ts'

const PHOTO = jpeg(640, 480)
const VIDEO = mp4({ seconds: 3, width: 640, height: 360 })

test('sends images and videos as an album', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001'))
  const group = server.group('Equipo', [ana, bot.phone])
  await ana.send(group, '¿fotos?')
  const question = await bot.event('message')
  const sent = await question.replyAlbum([
    { image: PHOTO, caption: 'la primera' },
    { video: VIDEO },
    { image: PHOTO }
  ])
  assert.deepEqual(
    sent.map(({ content }) => content.type),
    ['image', 'video', 'image']
  )

  const announced = await ana.next('message')
  assert.deepEqual(announced.content, { type: 'album', images: 2, videos: 1 })
  assert.equal(announced.quoted?.text, '¿fotos?')
  assert.equal(announced.album, undefined)
  for (const { id, content } of sent) {
    const received = await ana.next('message')
    assert.deepEqual([received.id, received.content.type], [id, content.type])
    assert.equal(received.album, announced.id)
    assert.equal(received.quoted, undefined)
    assert.ok((await received.download()).equals(content.type === 'video' ? VIDEO : PHOTO))
  }
  assert.deepEqual(bot.errors, [])
})

test('an album with a key is only received once', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const items = [{ image: PHOTO }, { image: PHOTO }]
  const options = { idempotencyKey: 'pedido 7' }
  const first = await bot.messenger.sendAlbum(ana.number, items, options)
  const second = await bot.messenger.sendAlbum(ana.number, items, options)
  assert.deepEqual(
    first.map(({ id }) => id),
    second.map(({ id }) => id)
  )
  assert.equal(new Set(first.map(({ id }) => id)).size, 2)
  await bot.messenger.send(ana.number, 'fin')
  const types: string[] = []
  while (types.at(-1) !== 'text') types.push((await ana.next('message')).content.type)
  assert.deepEqual(types, ['album', 'image', 'image', 'text'])
})

test('nothing is sent if the album cannot arrive whole', async context => {
  const server = await startServer(context)
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, server.phone('5215550001'))
  const missing = { path: 'no-existe.jpg' }
  await assert.rejects(
    bot.messenger.sendAlbum(ana.number, [{ image: PHOTO }, { image: missing }]),
    { code: 'ENOENT' }
  )
  await assert.rejects(bot.messenger.sendAlbum(ana.number, [{ image: PHOTO }]), {
    code: 'INVALID_ARGUMENT'
  })
  await assert.rejects(
    bot.messenger.sendAlbum('123@newsletter', [{ image: PHOTO }, { image: PHOTO }]),
    { code: 'INVALID_ARGUMENT' }
  )
  await bot.messenger.send(ana.number, 'fin')
  assert.equal((await ana.next('message')).text, 'fin')
})
