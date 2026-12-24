import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MediaDetails } from '../../src/media/file.ts'
import { mimeTypeOf } from '../../src/media/mime.ts'
import { Probe } from '../../src/media/probe/probe.ts'
import { jpeg, mp3, mp4, png, voice, wav, webp } from '../support/files.ts'

function examine(file: Buffer, pieceSize = file.length): Probe {
  const probe = new Probe()
  for (let start = 0; start < file.length; start += pieceSize) {
    probe.push(file.subarray(start, start + pieceSize))
  }
  probe.finish()
  return probe
}

const GIF = Buffer.from('R0lGODdhAwACAIAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7', 'base64')
const LOSSY = Buffer.from(
  'UklGRjQAAABXRUJQVlA4ICgAAACQAQCdASoIAAYAA4BaJaACdLoAA5gA/teV/Qp9nDTb/4ILin4p6gAA',
  'base64'
)
const LOSSLESS = Buffer.from('UklGRiIAAABXRUJQVlA4TBYAAAAvB0ABAAdQqCIXpf8BgCD8b5uI6H8I', 'base64')

const FILES: { name: string; file: Buffer; mimeType: string; details: MediaDetails }[] = [
  {
    name: 'a JPEG',
    file: jpeg(640, 480),
    mimeType: 'image/jpeg',
    details: { width: 640, height: 480 }
  },
  {
    name: 'a JPEG taken with the phone on its side',
    file: jpeg(640, 480, 6),
    mimeType: 'image/jpeg',
    details: { width: 480, height: 640 }
  },
  {
    name: 'a PNG',
    file: png(800, 600),
    mimeType: 'image/png',
    details: { width: 800, height: 600 }
  },
  { name: 'a GIF', file: GIF, mimeType: 'image/gif', details: { width: 3, height: 2 } },
  {
    name: 'a WebP with loss',
    file: LOSSY,
    mimeType: 'image/webp',
    details: { width: 8, height: 6, animated: false }
  },
  {
    name: 'a WebP without loss',
    file: LOSSLESS,
    mimeType: 'image/webp',
    details: { width: 8, height: 6, animated: false }
  },
  {
    name: 'a sticker',
    file: webp(512, 512),
    mimeType: 'image/webp',
    details: { width: 512, height: 512, animated: false }
  },
  {
    name: 'an animated sticker',
    file: webp(512, 512, true),
    mimeType: 'image/webp',
    details: { width: 512, height: 512, animated: true }
  },
  { name: 'an MP3', file: mp3(383), mimeType: 'audio/mpeg', details: { seconds: 10 } },
  { name: 'a WAV', file: wav(3), mimeType: 'audio/wav', details: { seconds: 3 } },
  {
    name: 'an MP4',
    file: mp4({ seconds: 12, width: 1280, height: 720, mediaSize: 200_000 }),
    mimeType: 'video/mp4',
    details: { seconds: 12, width: 1280, height: 720 }
  },
  {
    name: 'an MP4 recorded with the phone upright',
    file: mp4({ seconds: 12, width: 1280, height: 720, isRotated: true }),
    mimeType: 'video/mp4',
    details: { seconds: 12, width: 720, height: 1280 }
  }
]

for (const { name, file, mimeType, details } of FILES) {
  test(`recognises ${name}, however it arrives`, () => {
    for (const pieceSize of [1, 50, 4096, file.length]) {
      const probe = examine(file, pieceSize)
      assert.equal(probe.mimeType, mimeType)
      assert.deepEqual(probe.details, details)
    }
  })
}

test('gives a voice message its duration and a shape that follows the sound', () => {
  const silence = Array.from({ length: 320 }, () => 10)
  const talking = Array.from({ length: 320 }, () => 300)
  const { mimeType, details } = examine(voice([...silence, ...talking]), 1000)
  assert.equal(mimeType, 'audio/ogg; codecs=opus')
  assert.equal(details.seconds, 13)
  assert.equal(details.waveform?.length, 64)
  assert.ok(details.waveform.subarray(0, 32).every(volume => volume === 0))
  assert.ok(details.waveform.subarray(32).every(volume => volume === 100))
})

test('says nothing about what it does not know', () => {
  const { mimeType, details } = examine(Buffer.from('just some text'))
  assert.equal(mimeType, undefined)
  assert.deepEqual(details, {})
})

test('survives files that end too soon or have impossible numbers', () => {
  for (const { file } of FILES) {
    for (const length of [0, 3, 20, 30, 70, 90]) examine(file.subarray(0, length))
    for (let position = 4; position < Math.min(file.length, 300); position++) {
      const damaged = Buffer.from(file)
      damaged[position] = 0xff
      examine(damaged, 64)
    }
  }
})

test('knows the documents by their name', () => {
  assert.equal(mimeTypeOf('Report.PDF'), 'application/pdf')
  assert.equal(mimeTypeOf('archive.tar.gz'), 'application/gzip')
  assert.equal(mimeTypeOf('unknown.xyz'), undefined)
})
