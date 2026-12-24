import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { sha256 } from '../../src/crypto/primitives.ts'
import { MediaError } from '../../src/errors.ts'
import {
  Sidecar,
  decryptFile,
  deriveFileKeys,
  encryptFile,
  verifyFile
} from '../../src/media/cipher.ts'
import type { RemoteFile } from '../../src/media/file.ts'
import { collect } from '../../src/media/pieces.ts'

const KEY = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
const CONTENTS = Buffer.from(Array.from({ length: 100_000 }, (_, index) => index * 7))

/** Made with zapo-js 1.14.0 and Baileys 7, which agree with each other. */
const VECTORS: Record<string, { iv: string; hash: string; sidecar: string }> = {
  image: {
    iv: 'aa6a127218397cbd2383e4ccf7176a79',
    hash: 'a02d016829e5ece7ce782d62be0105aab68fb4b831e8d87c23dc27c7ddbf0f6d',
    sidecar: '9b4052db7c68f1b18cbea6a5e23230259b2cdd38'
  },
  video: {
    iv: 'f1dee5782cc4e2e7b07233b1e25de59b',
    hash: 'a58cfb33d6d1dcaef2a26f3b91c97621d25852cea8f7bcfd3a1422ef2086a7da',
    sidecar: 'dbdbc6a28f13ebda8a7def91377bdaba0420abe0'
  },
  audio: {
    iv: '13f8935709c20e2e8b0680f81b0dd5fb',
    hash: 'ef01e1a1e629fa430871c1bdd5eca6332076323eea36d9cba77e1d76ac4f2973',
    sidecar: 'acc08f4792769f184c44161860daf229c9ad12f5'
  },
  document: {
    iv: '25e9d370804de0bb33ea5db79453db66',
    hash: '4217b5e69b6d3024cc85f7b799ca3a9fe1784b2437a112476214520529383123',
    sidecar: 'fed7a37350f43c32d006e27ba6b9fe018572a2c3'
  },
  history: {
    iv: '1bbd91064f1502e1ad57057640fd66a2',
    hash: '0b7149512b106cb4cdcee0f9d21689708298ce3901cb16d3940dc4d04d969c08',
    sidecar: 'ae371c42e1f1c859f215811e13ffae6bf0a57ee1'
  },
  'app-state': {
    iv: 'c9c77ad8c829a4b405fdd16b4bcbd36b',
    hash: '893ff2e50a3c24a243cbe0814f9f71b7f8c50a53143dfea9e977c551fdca4857',
    sidecar: 'ec306f0150215c996210006c9b51f79836d001fb'
  }
}

function inPieces(data: Buffer, size: number): AsyncIterable<Buffer> {
  const pieces = Array.from({ length: Math.ceil(data.length / size) }, (_, index) =>
    data.subarray(index * size, (index + 1) * size)
  )
  return Readable.from(pieces, { objectMode: false })
}

function describeFile(contents: Buffer): RemoteFile {
  return {
    kind: 'image',
    size: contents.length,
    directPath: '/file',
    key: KEY,
    sha256: sha256(contents),
    encryptedSha256: Buffer.alloc(0)
  }
}

function failsAs(reason: MediaError['reason']) {
  return (error: unknown) => error instanceof MediaError && error.reason === reason
}

for (const [kind, vector] of Object.entries(VECTORS)) {
  test(`encrypts the files of "${kind}" as the other libraries do`, async () => {
    const keys = deriveFileKeys(kind as RemoteFile['kind'], KEY)
    assert.equal(keys.iv.toString('hex'), vector.iv)
    for (const size of [1000, 65_536, CONTENTS.length]) {
      const encrypted = await collect(encryptFile(inPieces(CONTENTS, size), keys))
      assert.equal(sha256(encrypted).toString('hex'), vector.hash)
      const sidecar = new Sidecar(keys)
      for await (const piece of inPieces(encrypted, size)) sidecar.update(piece)
      assert.equal(sidecar.finish().toString('hex'), vector.sidecar)
    }
  })
}

test('decrypts a file whatever the size of the pieces it arrives in', async () => {
  const keys = deriveFileKeys('image', KEY)
  for (const length of [1, 15, 16, 4096, 5000]) {
    const contents = CONTENTS.subarray(0, length)
    const encrypted = await collect(encryptFile(inPieces(contents, 1024), keys))
    for (const size of [1, 7, 10, 16, 1000, encrypted.length]) {
      assert.deepEqual(await collect(decryptFile(inPieces(encrypted, size), keys)), contents)
    }
  }
})

test('finds out that a file was changed or cut', async () => {
  const keys = deriveFileKeys('image', KEY)
  const encrypted = await collect(encryptFile(inPieces(CONTENTS, 65_536), keys))
  const changed = Buffer.from(encrypted)
  changed[5000] ^= 1
  for (const data of [changed, encrypted.subarray(0, -16), encrypted.subarray(0, 5)]) {
    await assert.rejects(collect(decryptFile(inPieces(data, 65_536), keys)), failsAs('corrupt'))
  }
})

test('does not give more bytes than the sender announced', async () => {
  const received: Buffer[] = []
  const read = async () => {
    const file = { ...describeFile(CONTENTS), size: 2500 }
    for await (const piece of verifyFile(inPieces(CONTENTS, 1000), file)) received.push(piece)
  }
  await assert.rejects(read(), failsAs('corrupt'))
  assert.equal(Buffer.concat(received).length, 2000)
})

test('compares the file with the hash that the sender gave', async () => {
  const file = describeFile(CONTENTS)
  assert.deepEqual(await collect(verifyFile(inPieces(CONTENTS, 1000), file)), CONTENTS)
  const other = { ...file, sha256: sha256('something else') }
  await assert.rejects(collect(verifyFile(inPieces(CONTENTS, 1000), other)), failsAs('corrupt'))
})
