import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { node } from '../../src/binary/node.ts'
import { randomBytes } from '../../src/crypto/primitives.ts'
import { Media } from '../../src/media/media.ts'
import { collect } from '../../src/media/pieces.ts'

/** What the server does with a request. `file` is what it should answer to a download. */
type Reply = (response: ServerResponse, request: IncomingMessage, file: Buffer) => void

interface Storage {
  host: string
  /** Method and range of everything that was requested. */
  requests: string[]
  /** How the next requests fail, before going back to normal. */
  failures: Reply[]
}

const store = (response: ServerResponse, request: IncomingMessage, files: Buffer[]) =>
  collect(request).then(contents => {
    response.end(JSON.stringify({ direct_path: `/files/${files.push(contents) - 1}` }))
  })

const serve: Reply = (response, { headers }, file) => {
  const start = Number(/\d+/.exec(headers.range ?? '')?.[0] ?? 0)
  response.writeHead(start > 0 ? 206 : 200).end(file.subarray(start))
}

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

async function startStorage(context: TestContext): Promise<Storage> {
  const requests: string[] = []
  const failures: Reply[] = []
  const files: Buffer[] = []
  const server = createServer((request, response) => {
    const { method, headers, url } = request
    requests.push(`${method} ${headers.range ?? ''}`.trim())
    const file = files[Number(/^\/files\/(\d+)/.exec(url!)?.[1])]
    const failure = failures.shift()
    if (failure) failure(response, request, file)
    else if (method === 'POST') void store(response, request, files)
    else serve(response, request, file)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests, failures }
}

/** `permissions` has one entry for each time that the chat server was asked where to upload. */
function openMedia(context: TestContext, ...hosts: string[]): Media & { permissions: number[] } {
  const permissions: number[] = []
  const ask = () => {
    const attrs = { auth: `permission-${permissions.push(Date.now())}`, ttl: '300' }
    const list = hosts.map(hostname => node('host', { hostname }))
    return Promise.resolve(node('iq', {}, [node('media_conn', attrs, list)]))
  }
  const media = new Media(ask, { isSecure: false })
  context.after(() => media.close())
  return Object.assign(media, { permissions })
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
