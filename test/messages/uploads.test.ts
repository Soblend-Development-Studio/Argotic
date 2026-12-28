import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { ArgoticError, Client, OutgoingContent } from '../../src/index.ts'
import type { Converter } from '../../src/media/converter.ts'
import { Uploads } from '../../src/messages/uploads.ts'
import type { MockPhone, MockServer } from '../../src/testing/index.ts'
import { createClient, linkClient } from '../support/client.ts'
import { jpeg, mp3, mp4, voice, webp } from '../support/files.ts'
import { startServer } from '../support/session.ts'
import { openMedia, startStorage } from '../support/storage.ts'

const PHOTO = jpeg(640, 480)
const THUMBNAIL = jpeg(100, 75)
const TWO_DAYS_MS = 2 * 24 * 3600 * 1000

interface Scene {
  server: MockServer
  client: Client
  /** The one that the client is linked to. */
  phone: MockPhone
  ana: MockPhone
  /** What the converter was asked for. */
  conversions: string[]
  /** Sends something to Ana, and returns what she receives. */
  send(content: OutgoingContent): Promise<Received>
}

interface Received {
  text: string | undefined
  mimeType: string
  /** Where the file is. */
  path: string
  thumbnail: Uint8Array | undefined
}

async function startScene(context: TestContext): Promise<Scene> {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const conversions: string[] = []
  const converter: Converter = {
    sticker: (_file, { shape }) => {
      conversions.push(`sticker ${shape}`)
      return shape === 'rounded'
        ? Promise.reject(new Error('cannot draw it'))
        : Promise.resolve(webp(512, 512))
    },
    thumbnail: () => {
      conversions.push('thumbnail')
      return Promise.resolve(THUMBNAIL)
    },
    voice: () => Promise.resolve(voice([20, 30, 40]))
  }
  const client = createClient(context, server, { converter })
  await linkClient(client, phone)
  const send: Scene['send'] = async message => {
    await client.send(ana.number, message)
    const { text, content } = await ana.next('message')
    assert.ok('file' in content)
    const thumbnail = 'thumbnail' in content ? content.thumbnail : undefined
    const { directPath: path, mimeType } = content.file
    return { text, path, mimeType, thumbnail }
  }
  return { server, client, phone, ana, conversions, send }
}

async function temporaryFile(context: TestContext, contents: Uint8Array): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'argotic-test-'))
  context.after(() => rm(folder, { recursive: true }))
  const path = join(folder, 'foto.jpg')
  await writeFile(path, contents)
  return path
}

async function publish(context: TestContext, contents: Uint8Array): Promise<string> {
  const site = createServer((_request, response) => response.end(contents))
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  context.after(() => site.close())
  return `http://127.0.0.1:${(site.address() as AddressInfo).port}/menu.jpg`
}

test('the same file is only uploaded once', async context => {
  const { conversions, send } = await startScene(context)
  const path = await temporaryFile(context, PHOTO)
  const url = await publish(context, PHOTO)
  const sources = {
    bytes: () => Buffer.from(PHOTO),
    path: () => ({ path }),
    address: () => ({ url }),
    stream: () => Readable.from([PHOTO.subarray(0, 100), PHOTO.subarray(100)])
  }
  for (const [name, open] of Object.entries(sources)) {
    conversions.length = 0
    const first = await send({ image: open(), caption: 'uno' })
    const second = await send({ image: open(), caption: 'dos' })
    assert.deepEqual([first.text, second.text], ['uno', 'dos'])
    assert.equal(second.path, first.path, name)
    assert.deepEqual(second.thumbnail, THUMBNAIL)
    assert.ok(conversions.length <= 1, name)
  }
})

test('messages that leave at the same time share the upload', async context => {
  const { server, client, ana } = await startScene(context)
  const people = [ana, server.phone('5215550003'), server.phone('5215550004')]
  await Promise.all(people.map(({ number }) => client.send(number, { image: PHOTO })))
  const paths = people.map(async person => {
    const message = await person.next('message')
    assert.deepEqual(await message.download(), PHOTO)
    return 'file' in message.content && message.content.file.directPath
  })
  assert.equal(new Set(await Promise.all(paths)).size, 1)
})

test('a file that changed is another one', async context => {
  const { send } = await startScene(context)
  const path = await temporaryFile(context, PHOTO)
  const before = await send({ image: { path } })
  await writeFile(path, jpeg(320, 200, 6))
  assert.notEqual((await send({ image: { path } })).path, before.path)
})

test('what is wanted from a file makes it another one', async context => {
  const { conversions, send } = await startScene(context)
  const sent = [
    await send({ image: PHOTO }),
    await send({ image: PHOTO, thumbnail: jpeg(50, 50) }),
    await send({ document: PHOTO, fileName: 'foto.jpg' }),
    await send({ document: PHOTO, fileName: 'foto.png' }),
    await send({ sticker: PHOTO }),
    await send({ sticker: PHOTO, shape: 'circle' })
  ]
  assert.equal(new Set(sent.map(({ path }) => path)).size, sent.length)
  assert.deepEqual(conversions, ['thumbnail', 'sticker undefined', 'sticker circle'])
})

test('a converted file is not of the type that was given', async context => {
  const { send } = await startScene(context)
  const song = { audio: mp3(20), mimeType: 'audio/mpeg' }
  assert.equal((await send(song)).mimeType, 'audio/mpeg')
  assert.equal((await send({ ...song, voice: true })).mimeType, 'audio/ogg; codecs=opus')
})

test('what can only be opened once, or is in a channel, has its own file', async context => {
  const { server, client, phone, send } = await startScene(context)
  const video = mp4({ seconds: 3, width: 100, height: 100 })
  const secret = [await send({ video, viewOnce: true }), await send({ video, viewOnce: true })]
  const known = await send({ video })
  assert.equal(new Set([...secret, known].map(({ path }) => path)).size, 3)

  const news = server.channel('Noticias', phone)
  const posts = [await client.send(news.jid, { video }), await client.send(news.jid, { video })]
  const paths = posts.map(({ content }) => 'file' in content && content.file.directPath)
  assert.equal(new Set([...paths, known.path]).size, 3)
})

test('an upload is used for two days', async context => {
  const { send } = await startScene(context)
  const first = await send({ image: PHOTO })
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() + TWO_DAYS_MS - 60_000 })
  assert.equal((await send({ image: PHOTO })).path, first.path)
  context.mock.timers.tick(120_000)
  assert.notEqual((await send({ image: PHOTO })).path, first.path)
})

test('tries again what could not be sent', async context => {
  const { conversions, send } = await startScene(context)
  const content: OutgoingContent = { sticker: PHOTO, shape: 'rounded' }
  await assert.rejects(send(content), /cannot draw it/)
  await assert.rejects(send(content), /cannot draw it/)
  assert.deepEqual(conversions, ['sticker rounded', 'sticker rounded'])
})

test('nothing is uploaded after closing', async context => {
  const { host, requests } = await startStorage(context)
  const media = openMedia(context, host)
  const uploads = new Uploads(media, undefined)
  await uploads.prepare({ image: PHOTO }, false)

  const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>()
  let opened = 0
  async function* slow() {
    opened++
    await arrived
    yield jpeg(320, 200)
  }
  const results = Promise.allSettled(
    Array.from({ length: 6 }, () => uploads.prepare({ image: slow() }, false))
  )
  while (opened < 4) await new Promise(setImmediate)
  media.close()
  arrive()
  for (const result of await results) {
    assert.equal(result.status, 'rejected')
    assert.equal((result.reason as ArgoticError).code, 'CONNECTION_CLOSED')
  }
  assert.equal(opened, 4, 'the rest were waiting for their turn')
  assert.deepEqual(requests, ['POST'])
})
