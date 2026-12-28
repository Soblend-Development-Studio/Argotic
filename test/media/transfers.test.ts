import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BinaryNode } from '../../src/binary/node.ts'
import { randomBytes } from '../../src/crypto/primitives.ts'
import { ArgoticError } from '../../src/errors.ts'
import { openMedia, startStorage, type Reply } from '../support/storage.ts'

const TEN_MINUTES_MS = 10 * 60 * 1000
const SIX_HOURS_MS = 6 * 3600 * 1000

const refuse =
  (status: number): Reply =>
  (response, request) => {
    request.resume()
    response.writeHead(status).end()
  }

const cutAt =
  (length: number): Reply =>
  (response, _request, file) => {
    response.writeHead(200, { 'content-length': file.length })
    response.write(file.subarray(0, length), () => response.destroy())
  }

describe('a transfer', { concurrency: true }, () => {
  test('is tried again when the server fails', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    const contents = randomBytes(300_000)
    failures.push(refuse(503))
    const file = await media.upload('document', contents)
    failures.push(refuse(500))
    assert.deepEqual(await media.download(file), contents)
    assert.deepEqual(requests, ['POST', 'POST', 'GET', 'GET'])
    assert.equal(media.permissions.length, 1)
  })

  test('goes to another server when one is down', async context => {
    const { host } = await startStorage(context)
    const media = openMedia(context, '127.0.0.1:1', host)
    const contents = randomBytes(1000)
    const file = await media.upload('document', contents)
    assert.deepEqual(await media.download(file), contents)
  })

  test('goes on from where it was cut', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    const contents = randomBytes(300_000)
    const file = await media.upload('document', contents)
    failures.push(cutAt(100_000), (response, _request, all) => {
      response.writeHead(206, { 'content-length': all.length - 100_000 })
      response.write(all.subarray(100_000, 150_000), () => response.destroy())
    })
    assert.deepEqual(await media.download(file), contents)
    assert.deepEqual(requests.slice(1), ['GET', 'GET bytes=100000-', 'GET bytes=150000-'])
  })

  test('skips what it already had if the server starts from the beginning', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    const contents = randomBytes(300_000)
    const file = await media.upload('document', contents)
    failures.push(cutAt(100_000), (response, _request, all) => response.end(all))
    assert.deepEqual(await media.download(file), contents)
    assert.deepEqual(requests.slice(1), ['GET', 'GET bytes=100000-'])
  })

  test('asks for another permission when the one it has is not valid', async context => {
    const { host, failures } = await startStorage(context)
    const media = openMedia(context, host)
    failures.push(refuse(401))
    await media.upload('document', randomBytes(1000))
    assert.equal(media.permissions.length, 2)
  })

  test('starts with the permission that was asked for before', async context => {
    const { host } = await startStorage(context)
    const media = openMedia(context, host)
    media.prepare()
    await media.upload('document', randomBytes(1000))
    assert.equal(media.permissions.length, 1)
  })

  test('shares the permission with the ones that start at the same time', async context => {
    const { host } = await startStorage(context)
    const media = openMedia(context, host)
    const files = Array.from({ length: 12 }, (_, index) => randomBytes(1000 + index))
    const uploaded = await Promise.all(files.map(file => media.upload('document', file)))
    assert.deepEqual(await Promise.all(uploaded.map(file => media.download(file))), files)
    assert.equal(media.permissions.length, 1)
  })

  test('uploads a few files at once, not all of them', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    const waiting: ServerResponse[] = []
    failures.push(
      ...Array.from({ length: 4 }, (): Reply => (response, request) => {
        request.resume()
        waiting.push(response)
      })
    )
    const uploads = Array.from({ length: 6 }, () => media.upload('document', randomBytes(10)))
    while (waiting.length < 4) await sleep(5)
    await sleep(50)
    assert.equal(requests.length, 4)
    for (const response of waiting) response.end('{"direct_path":"/files/0"}')
    await Promise.all(uploads)
    assert.equal(requests.length, 6)
  })

  test('gives up when nothing works', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    failures.push(...[500, 502, 503, 429].map(refuse))
    await assert.rejects(media.upload('document', randomBytes(1000)), {
      name: 'MediaError',
      code: 'MEDIA_FAILED',
      reason: 'unreachable',
      status: 429
    })
    assert.equal(requests.length, 4)
  })

  test('is not tried again when that would not help', async context => {
    const { host, requests, failures } = await startStorage(context)
    const media = openMedia(context, host)
    failures.push(refuse(413))
    const upload = media.upload('document', randomBytes(1000))
    await assert.rejects(upload, { reason: 'rejected', status: 413 })
    const file = await media.upload('document', randomBytes(1000))
    for (const status of [403, 404, 410]) {
      failures.push(refuse(status))
      await assert.rejects(media.download(file), { reason: 'expired', status })
    }
    failures.push(refuse(416))
    await assert.rejects(media.download(file), { reason: 'rejected', status: 416 })
    assert.equal(requests.length, 6)
  })

  test('only connects to the servers of WhatsApp', async context => {
    const { host, requests } = await startStorage(context)
    const media = openMedia(context, host)
    const file = await media.upload('document', randomBytes(1000))
    const elsewhere = await startStorage(context)
    const paths = [
      `//${elsewhere.host}/files/0`,
      `/\\${elsewhere.host}/files/0`,
      `/\t/${elsewhere.host}/files/0`,
      `http://${elsewhere.host}/files/0`,
      `@${elsewhere.host}/files/0`,
      ''
    ]
    for (const directPath of paths) {
      await assert.rejects(media.download({ ...file, directPath }), { reason: 'rejected' })
    }
    assert.deepEqual([requests.length, elsewhere.requests.length], [1, 0])
  })

  test('says that the file was changed on the way', async context => {
    const { host, failures } = await startStorage(context)
    const media = openMedia(context, host)
    const file = await media.upload('document', randomBytes(1000))
    failures.push((response, _request, contents) => {
      const changed = Buffer.from(contents)
      changed[500] ^= 1
      response.end(changed)
    })
    await assert.rejects(media.download(file), { reason: 'corrupt' })
    const longer = { ...file, size: file.size - 1 }
    await assert.rejects(media.download(longer), { reason: 'corrupt' })
  })
})

test('does not wait for a permission while it has one', async context => {
  const { host, requests } = await startStorage(context)
  const media = openMedia(context, host)
  const { ask: answer } = media
  const upload = () => media.upload('document', randomBytes(1000))
  await upload()

  context.mock.timers.enable({ apis: ['Date'], now: Date.now() + TEN_MINUTES_MS })
  media.ask = () => Promise.reject(new Error('the chat server is away'))
  await upload()
  const { promise, resolve } = Promise.withResolvers<BinaryNode>()
  const asking = context.mock.fn(() => promise)
  media.ask = asking
  await Promise.all([upload(), upload()])
  assert.equal(asking.mock.callCount(), 1)
  assert.equal(requests.length, 4)

  context.mock.timers.tick(SIX_HOURS_MS)
  const waiting = upload()
  await sleep(50)
  assert.equal(requests.length, 4, 'the one it had is over')
  resolve(await answer({ xmlns: 'w:m', type: 'set' }))
  await waiting
  assert.equal(asking.mock.callCount(), 1)
})

test('nothing is downloaded once the client is closed', async context => {
  const { host, requests } = await startStorage(context)
  const file = await openMedia(context, host).upload('document', randomBytes(1000))
  const media = openMedia(context, host)
  const { ask } = media
  const closed = new ArgoticError('CONNECTION_CLOSED', 'The session is not connected')
  const refuseLater = () => {
    media.close()
    media.ask = () => Promise.reject(closed)
  }

  const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>()
  media.ask = query => arrived.then(() => ask(query))
  media.prepare()
  refuseLater()
  arrive()
  await new Promise(setImmediate)
  await assert.rejects(media.download(file), closed)

  media.ask = ask
  await media.download(file)
  refuseLater()
  await assert.rejects(media.download(file), closed)
  assert.deepEqual(requests, ['POST', 'GET'])
})

test('connects again if the server closed a connection that was idle', async context => {
  const { host, requests, failures } = await startStorage(context)
  const media = openMedia(context, host)
  const { directPath } = await media.upload('document', randomBytes(1000))
  const url = `http://${host}${directPath}`
  const contents = await media.load({ url })
  failures.push((_response, request) => request.socket.destroy())
  assert.deepEqual(await media.load({ url }), contents)
  assert.deepEqual(requests, ['POST', 'GET', 'GET', 'GET'])
})

test('what is small does not wait to fill a packet', async context => {
  const { host } = await startStorage(context)
  const setNoDelay = context.mock.method(Socket.prototype, 'setNoDelay')
  await openMedia(context, host).upload('document', randomBytes(1000))
  assert.deepEqual(setNoDelay.mock.calls[0].arguments, [true])
})

test('does not wait forever for a server that stops sending', async context => {
  const { host, requests, failures } = await startStorage(context)
  const media = openMedia(context, host)
  const contents = randomBytes(300_000)
  const file = await media.upload('document', contents)
  failures.push((response, _request, all) => {
    response.writeHead(200, { 'content-length': all.length })
    response.write(all.subarray(0, 100_000))
  })
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const download = media.download(file)
  while (requests.length < 3) {
    await new Promise(setImmediate)
    context.mock.timers.tick(1000)
  }
  assert.deepEqual(await download, contents)
})
