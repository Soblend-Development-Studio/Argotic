import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import sharp, { type Sharp } from 'sharp'
import { sharpConverter } from '../../src/converter/sharp.ts'
import { randomBytes } from '../../src/crypto/primitives.ts'
import type { Message } from '../../src/index.ts'
import { probeFile } from '../../src/media/probe/probe.ts'
import { signSticker } from '../../src/media/sticker-file.ts'
import type { MockPhone } from '../../src/testing/index.ts'
import { createClient, linkClient } from '../support/client.ts'
import { startServer } from '../support/session.ts'

const FFMPEG = process.env.ARGOTIC_TEST_FFMPEG
const skip = FFMPEG ? false : 'set ARGOTIC_TEST_FFMPEG to the path of FFmpeg'

const photo = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#F2401B' } })

/** The hardest image to compress. */
const noise = () =>
  sharp(randomBytes(512 * 512 * 3), { raw: { width: 512, height: 512, channels: 3 } })

async function animate(images: readonly Sharp[]): Promise<Sharp> {
  const frames = await Promise.all(images.map(image => image.png().toBuffer()))
  return sharp(frames, { join: { animated: true } })
}

/** Two frames of different colours. */
async function animation(): Promise<Buffer> {
  const [red, blue] = ['red', 'blue'].map(background =>
    sharp({ create: { width: 60, height: 40, channels: 3, background } })
  )
  return (await animate([red, blue])).gif({ delay: [100, 100] }).toBuffer()
}

/** Opacity from 0 to 255 of a point of the first frame. */
async function opacityAt(image: Uint8Array, x: number, y: number): Promise<number> {
  const { data } = await sharp(image)
    .ensureAlpha()
    .extract({ left: x, top: y, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true })
  return data[3]
}

/** What FFmpeg makes of a pattern that it draws itself. */
function record(context: TestContext, extension: string, options: readonly string[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'argotic-test-'))
  context.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, `recording.${extension}`)
  execFileSync(FFMPEG!, ['-v', 'error', '-f', 'lavfi', ...options, path])
  return path
}

test('makes stickers from any image', async () => {
  const converter = sharpConverter()
  const wide = await photo(800, 400).jpeg().toBuffer()
  const whole = await converter.sticker(wide, {})
  assert.deepEqual(probeFile(whole).details, { width: 512, height: 512, animated: false })
  assert.equal(await opacityAt(whole, 256, 5), 0, 'what is missing is transparent')
  assert.equal(await opacityAt(whole, 256, 256), 255)

  const filled = await converter.sticker(wide, { fit: 'cover' })
  assert.equal(await opacityAt(filled, 256, 5), 255)
  const round = await converter.sticker(wide, { fit: 'cover', shape: 'circle' })
  assert.equal(await opacityAt(round, 2, 2), 0)
  assert.equal(await opacityAt(round, 256, 256), 255)

  const lying = await photo(800, 400).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  const straight = await converter.sticker(lying, {})
  assert.deepEqual([await opacityAt(straight, 256, 5), await opacityAt(straight, 5, 256)], [255, 0])
})

test('a sticker is not heavier than what WhatsApp shows', async () => {
  const converter = sharpConverter()
  const still = await converter.sticker(await noise().png().toBuffer(), {})
  assert.ok(still.length <= 100_000, `${still.length} bytes`)
  const animated = await animate(Array.from({ length: 12 }, noise))
  const heavy = await animated.webp({ effort: 0 }).toBuffer()
  const moving = await converter.sticker(heavy, { shape: 'circle' })
  assert.ok(moving.length <= 500_000, `${moving.length} bytes`)
})

test('an animation is still one, also with another shape', async () => {
  const sticker = await sharpConverter().sticker(await animation(), { shape: 'circle' })
  assert.deepEqual(probeFile(sticker).details, { width: 512, height: 512, animated: true })
  assert.equal((await sharp(sticker).metadata()).pages, 2)
  assert.equal(await opacityAt(sticker, 2, 256), 0)
})

test('makes thumbnails, with the image the right way up', async () => {
  const lying = await photo(400, 200).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  const thumbnail = await sharpConverter().thumbnail(lying, 'image')
  assert.deepEqual(probeFile(thumbnail!).details, { width: 50, height: 100 })
  assert.equal(await sharpConverter().thumbnail(lying, 'video'), undefined, 'needs FFmpeg')
})

test('writes who made a sticker, and the image is the same', async () => {
  const credits = { pack: 'Panadería', author: 'Lupe', emojis: ['🥐'] }
  for (const image of [
    await photo(512, 512).webp({ lossless: true }).toBuffer(),
    await photo(512, 512).webp().toBuffer(),
    await sharpConverter().sticker(await animation(), {})
  ]) {
    const signed = signSticker(signSticker(image, { pack: 'otro' }), credits)
    const { width, height, exif, pages } = await sharp(signed).metadata()
    assert.deepEqual([width, height], [512, 512])
    assert.equal(pages, (await sharp(image).metadata()).pages)
    const text = exif!.subarray(exif!.indexOf('{')).toString()
    const details = JSON.parse(text) as Record<string, unknown>
    assert.match(String(details['sticker-pack-id']), /^[\da-f-]{36}$/)
    assert.equal(details['sticker-pack-name'], 'Panadería')
    assert.equal(details['sticker-pack-publisher'], 'Lupe')
    assert.deepEqual(details.emojis, ['🥐'])
    const [before, after] = await Promise.all(
      [image, signed].map(file => sharp(file, { animated: true }).ensureAlpha().raw().toBuffer())
    )
    assert.ok(before.equals(after))
  }
})

test('the client converts what it sends', async context => {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(
    createClient(context, server, { converter: sharpConverter() }),
    phone
  )
  const image = await photo(300, 300).png().toBuffer()
  await client.send(ana.number, { sticker: image, pack: 'Panadería', author: 'Lupe' })
  const { content, file } = await receive(ana)
  assert.ok(content.type === 'sticker')
  assert.equal(probeFile(file).details.width, 512)
  assert.match(file.toString('latin1'), /"sticker-pack-publisher":"Lupe"/)

  // What is already in the servers can have another author too, or be a sticker without being one.
  await client.send(ana.number, { sticker: content.file, author: 'Beto' })
  assert.match((await receive(ana)).file.toString('latin1'), /"sticker-pack-publisher":"Beto"/)
  const uploaded = await client.media.upload('image', image)
  await client.send(ana.number, { sticker: uploaded })
  assert.equal(probeFile((await receive(ana)).file).details.width, 512)

  async function* pieces() {
    yield image.subarray(0, 100)
    yield await Promise.resolve(image.subarray(100))
  }
  await client.send(ana.number, { image: pieces() })
  const picture = await receive(ana)
  assert.ok(picture.file.equals(image))
  assert.equal(picture.content.type === 'image' && picture.content.thumbnail?.[0], 0xff)

  const broken = Buffer.from('esto no es una imagen')
  await client.send(ana.number, { image: broken })
  assert.ok((await receive(ana)).file.equals(broken))
})

test('makes stickers, thumbnails and voice messages with FFmpeg', { skip }, async context => {
  const converter = sharpConverter({ ffmpeg: FFMPEG })
  const video = record(context, 'mp4', ['-i', 'testsrc=duration=2:size=320x180:rate=24'])
  const sticker = await converter.sticker({ path: video }, {})
  assert.deepEqual(probeFile(sticker).details, { width: 512, height: 512, animated: true })
  const thumbnail = await converter.thumbnail(readFileSync(video), 'video')
  assert.deepEqual(probeFile(thumbnail!).details, { width: 100, height: 56 })

  const sound = record(context, 'mp3', ['-i', 'sine=frequency=440:duration=3'])
  const voice = probeFile((await converter.voice({ path: sound }))!)
  assert.equal(voice.mimeType, 'audio/ogg; codecs=opus')
  assert.equal(voice.details.seconds, 3)
  assert.equal(voice.details.waveform?.length, 64)
})

test('FFmpeg is not given a file that can name others', async context => {
  const folder = mkdtempSync(join(tmpdir(), 'argotic-test-'))
  context.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'video.mp4')
  writeFileSync(path, '#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n')
  const converter = sharpConverter({ ffmpeg: 'ffmpeg-that-does-not-exist' })
  await assert.rejects(converter.voice({ path }), /known format/)
  await assert.rejects(converter.voice(Buffer.from('OggS')), /not installed/)
})

async function receive(phone: MockPhone): Promise<{ content: Message['content']; file: Buffer }> {
  const message = await phone.next('message')
  return { content: message.content, file: await message.download() }
}
