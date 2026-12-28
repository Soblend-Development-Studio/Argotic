import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { randomBytes } from '../../src/crypto/primitives.ts'
import type { MediaFile } from '../../src/media/file.ts'
import { collect } from '../../src/media/pieces.ts'
import type { MessageContent } from '../../src/messages/content.ts'
import type { Message } from '../../src/messages/message.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { jpeg, mp4, png, voice, webp } from '../support/files.ts'
import { holdAnswers, startBot, type Bot } from '../support/messages.ts'
import { startServer } from '../support/session.ts'

interface Scene {
  server: MockServer
  ana: MockPhone
  bot: Bot
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const ana = server.phone('5215550002', { name: 'Ana' })
  const bot = await startBot(context, server, server.phone('5215550001', { name: 'Bot' }))
  context.after(() => {
    bot.media.close()
    ana.media.close()
  })
  return { server, ana, bot }
}

async function temporaryFolder(context: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'argotic-test-'))
  context.after(() => rm(folder, { recursive: true }))
  return folder
}

/** Another folder for what the library leaves in the one of the system. */
async function moveTemporaryFiles(context: TestContext): Promise<string> {
  const previous = tmpdir()
  const folder = await temporaryFolder(context)
  const use = (path: string) => Object.assign(process.env, { TEMP: path, TMPDIR: path })
  use(folder)
  context.after(() => use(previous))
  return folder
}

function contentOf<Type extends MessageContent['type']>(
  message: Message,
  type: Type
): MessageContent & { type: Type } {
  assert.equal(message.content.type, type)
  return message.content as MessageContent & { type: Type }
}

test('sends a picture that looks the same for who receives it', async context => {
  const { ana, bot } = await startScene(context)
  const picture = jpeg(640, 480)
  const thumbnail = jpeg(100, 75)
  const sent = await bot.messenger.send(ana.jid, {
    image: picture,
    caption: 'Hola @5215550002',
    mentions: [ana.jid],
    thumbnail
  })
  const received = await ana.next('message')
  const { file, ...looks } = contentOf(received, 'image')
  assert.deepEqual(looks, {
    type: 'image',
    caption: `Hola @${ana.lid.split('@')[0]}`,
    width: 640,
    height: 480,
    viewOnce: false,
    thumbnail
  })
  assert.equal(received.mentionsMe, true)
  assert.equal(file.mimeType, 'image/jpeg')
  assert.equal(file.size, picture.length)
  assert.deepEqual(await received.download(), picture)
  assert.deepEqual(await sent.download(), picture)
})

test('receives files in memory, in the disk and as a stream', async context => {
  const { ana, bot } = await startScene(context)
  const folder = await temporaryFolder(context)
  const contents = randomBytes(700_000)
  await writeFile(join(folder, 'informe.pdf'), contents)
  await ana.send(bot.phone, { document: { path: join(folder, 'informe.pdf') }, pages: 3 })

  const message = await bot.event('message')
  const { fileName, pages, file } = contentOf(message, 'document')
  assert.deepEqual([fileName, pages, file.mimeType], ['informe.pdf', 3, 'application/pdf'])
  assert.deepEqual(await message.download(), contents)
  assert.deepEqual(await collect(message.stream()), contents)
  await message.downloadTo(join(folder, 'copia.pdf'))
  assert.deepEqual(await readFile(join(folder, 'copia.pdf')), contents)
  assert.deepEqual((await readdir(folder)).sort(), ['copia.pdf', 'informe.pdf'])
})

test('sends what comes from an address or from a stream, whatever its size', async context => {
  const { ana, bot } = await startScene(context)
  const folder = await moveTemporaryFiles(context)
  const contents = randomBytes(6_000_000)
  const site = createServer((request, response) => {
    if (request.url === '/latest') response.writeHead(302, { location: '/files/datos.zip' }).end()
    else response.end(contents)
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  context.after(() => site.close())
  const { port } = site.address() as AddressInfo

  await bot.messenger.send(ana.jid, { document: { url: `http://127.0.0.1:${port}/latest` } })
  const fromAddress = await ana.next('message')
  assert.equal(contentOf(fromAddress, 'document').fileName, 'latest')
  assert.deepEqual(await fromAddress.download(), contents)

  const document = Readable.from([contents.subarray(0, 100), contents.subarray(100)])
  await bot.messenger.send(ana.jid, { document, fileName: 'datos.zip' })
  const fromStream = await ana.next('message')
  assert.equal(contentOf(fromStream, 'document').file.mimeType, 'application/zip')
  assert.deepEqual(await fromStream.download(), contents)
  assert.deepEqual(await readdir(folder), [])
})

test('fills in what a voice message, a video and a sticker need', async context => {
  const { ana, bot } = await startScene(context)
  const recording = voice(Array.from({ length: 250 }, (_, index) => 20 + (index % 100)))
  await bot.messenger.send(ana.jid, { audio: recording, voice: true })
  const audio = contentOf(await ana.next('message'), 'audio')
  assert.deepEqual([audio.voice, audio.seconds, audio.waveform?.length], [true, 5, 64])
  assert.equal(audio.file.mimeType, 'audio/ogg; codecs=opus')

  const clip = mp4({ seconds: 8, width: 1920, height: 1080, mediaSize: 150_000 })
  await bot.messenger.send(ana.jid, { video: clip, gif: true, viewOnce: true })
  const received = await ana.next('message')
  const video = contentOf(received, 'video')
  assert.deepEqual([video.width, video.height, video.seconds], [1920, 1080, 8])
  assert.deepEqual([video.gif, video.note, video.viewOnce], [true, false, true])
  // One code of ten bytes for each 64 KB, to play it while it arrives.
  assert.equal(received.raw.videoMessage?.streamingSidecar?.length, 30)

  await bot.messenger.send(ana.jid, { video: clip, note: true })
  assert.equal(contentOf(await ana.next('message'), 'video').note, true)

  await bot.messenger.send(ana.jid, { sticker: webp(512, 512, true) })
  const sticker = await ana.next('message')
  assert.equal(contentOf(sticker, 'sticker').animated, true)
  await assert.rejects(bot.messenger.send(ana.jid, { sticker: png(512, 512) }), {
    code: 'INVALID_ARGUMENT'
  })
})

test('uploads a file only once to send it many times', async context => {
  const { server, ana, bot } = await startScene(context)
  const luis = server.phone('5215550003', { name: 'Luis' })
  const picture = png(300, 200)
  const file = await bot.media.upload('image', picture)
  assert.deepEqual([file.width, file.height], [300, 200])
  const paths: string[] = []
  for (const person of [ana, luis]) {
    await bot.messenger.send(person.jid, { image: file })
    const message = await person.next('message')
    paths.push(contentOf(message, 'image').file.directPath)
    assert.deepEqual(await message.download(), picture)
  }
  assert.deepEqual(paths, [file.directPath, file.directPath])

  await bot.messenger.send(ana.jid, { image: file, mimeType: 'image/apng' })
  assert.equal(contentOf(await ana.next('message'), 'image').file.mimeType, 'image/apng')
})

test('has the permission to upload files since it connects', async context => {
  const { ana, bot } = await startScene(context)
  const { asked } = holdAnswers(context, bot.session)
  await bot.messenger.send(ana.jid, { image: jpeg(640, 480) })
  assert.ok(!asked.includes('w:m'))
})

test('answers with the file of the message that somebody quotes', async context => {
  const { ana, bot } = await startScene(context)
  const picture = webp(512, 512)
  const photo = await ana.send(bot.phone, { image: picture })
  await ana.send(bot.phone, 'conviértela en sticker', { quote: photo })
  const { quoted } = await bot.event('message', 1)
  assert.equal(quoted?.content.type, 'image')
  const sticker = await quoted.download()
  assert.deepEqual(sticker, picture)
  await quoted.react('👀')
  assert.equal((await ana.next('reaction')).target.id, photo.id)
})

test('publishes files in a channel and takes them to other chats', async context => {
  const { server, ana, bot } = await startScene(context)
  const news = server.channel('Noticias', bot.phone)
  const club = server.channel('Club', bot.phone)
  const followers = await startBot(context, server, server.phone('5215550004'))
  context.after(() => followers.media.close())
  await followers.channels.follow(news.jid)
  await followers.channels.follow(club.jid)

  const picture = jpeg(320, 200)
  await bot.messenger.send(news.jid, { image: picture, caption: 'Hoy' })
  const post = await followers.event('post')
  const { file } = contentOf(post, 'image')
  assert.deepEqual([file.key.length, file.encryptedSha256.length], [0, 0])
  assert.deepEqual(await post.download(), picture)

  // What is public has to be encrypted to leave the channel, and the other way around.
  await followers.messenger.send(ana.jid, { forward: post })
  const forwarded = await ana.next('message')
  assert.equal(forwarded.forwarded, true)
  assert.equal(forwarded.text, 'Hoy')
  assert.equal(contentOf(forwarded, 'image').file.key.length, 32)
  assert.deepEqual(await forwarded.download(), picture)

  const fromAna = await ana.send(bot.phone, { image: jpeg(100, 100) })
  await bot.messenger.send(club.jid, { forward: await bot.event('message') })
  const second = await followers.event('post', 1)
  assert.equal(contentOf(second, 'image').file.key.length, 0)
  assert.deepEqual(await second.download(), await fromAna.download())
})

test('forwards a file without uploading it again', async context => {
  const { server, ana, bot } = await startScene(context)
  const luis = server.phone('5215550003')
  await ana.send(bot.phone, { video: mp4({ seconds: 3, width: 100, height: 100 }) })
  const original = await bot.event('message')
  await bot.messenger.send(luis.jid, { forward: original })
  const copy = await luis.next('message')
  const [before, after] = [original, copy].map(({ raw }) => raw.videoMessage!)
  assert.deepEqual({ ...after, contextInfo: undefined }, { ...before, contextInfo: undefined })
})

test('asks the phone for the files that WhatsApp has already deleted', async context => {
  const { server, ana, bot } = await startScene(context)
  const picture = jpeg(640, 480)
  await ana.send(bot.phone, { image: picture })
  const message = await bot.event('message')
  const { file } = contentOf(message, 'image')
  const { directPath } = file
  server.expireFiles()

  const copies = await Promise.all([message.download(), message.download()])
  assert.deepEqual(copies, [picture, picture])
  assert.notEqual(file.directPath, directPath)
  assert.deepEqual(await bot.media.download(file), picture)

  // Without the message there is nothing to ask the phone for.
  server.expireFiles()
  await assert.rejects(bot.media.download(file), { name: 'MediaError', reason: 'expired' })
})

test('says that a file is lost when the phone does not have it either', async context => {
  const { server, ana, bot } = await startScene(context)
  const photo = await ana.send(bot.phone, { image: jpeg(640, 480) })
  await bot.event('message')
  const unknown = { ...photo, raw: photo.raw, id: '3EB0AAAAAAAAAAAAAAAAAA' }
  await ana.send(bot.phone, 'mira', { quote: unknown })
  const { quoted } = await bot.event('message', 1)
  server.expireFiles()
  await assert.rejects(quoted!.download(), { name: 'MediaError', reason: 'expired' })
})

test('downloads later a file that was stored as JSON', async context => {
  const { ana, bot } = await startScene(context)
  const picture = jpeg(640, 480)
  await ana.send(bot.phone, { image: picture })
  const { file } = contentOf(await bot.event('message'), 'image')
  const stored = JSON.parse(JSON.stringify(file)) as MediaFile
  assert.deepEqual(await bot.media.download(stored), picture)
  await bot.messenger.send(ana.jid, { image: stored })
  assert.deepEqual(await (await ana.next('message')).download(), picture)
})

test('rejects what is not a file', async context => {
  const { ana, bot } = await startScene(context)
  const attempts = [
    { image: 'C:/Users/somebody/secret.txt' as never },
    { image: Buffer.alloc(0) },
    { image: Readable.from(['text']) },
    { image: { url: 'file:///etc/passwd' } }
  ]
  for (const content of attempts) {
    await assert.rejects(bot.messenger.send(ana.jid, content), { code: 'INVALID_ARGUMENT' })
  }
  await assert.rejects(bot.messenger.send(ana.jid, { image: { path: 'no-such-file.jpg' } }), {
    code: 'ENOENT'
  })
  await ana.send(bot.phone, 'hola')
  await assert.rejects((await bot.event('message')).download(), { code: 'INVALID_ARGUMENT' })
})

test('interrupts a transfer', async context => {
  const { ana, bot } = await startScene(context)
  const cancelled = bot.media.upload('document', randomBytes(3_000_000), {
    signal: AbortSignal.abort(new Error('no longer needed'))
  })
  await assert.rejects(cancelled, { message: 'no longer needed' })
  const upload = bot.media.upload('document', randomBytes(3_000_000))
  bot.media.close()
  await assert.rejects(upload, { code: 'CONNECTION_CLOSED' })

  await ana.send(bot.phone, { image: jpeg(640, 480) })
  assert.ok(await (await bot.event('message')).download())
})
