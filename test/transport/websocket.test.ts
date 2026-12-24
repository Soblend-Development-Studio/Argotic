import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { WebSocketClient, type WebSocketHandler } from '../../src/transport/websocket.ts'
import { certificate, listen, startHttpProxy, startSocksProxy } from '../support/network.ts'

const never = new AbortController().signal

interface Recorder extends WebSocketHandler {
  data: Buffer[]
  drains: number
  closed: Promise<Error | undefined>
  bytes(count: number): Promise<Buffer>
}

function record(): Recorder {
  const data: Buffer[] = []
  const { promise: closed, resolve: onClose } = Promise.withResolvers<Error | undefined>()
  const recorder: Recorder = {
    data,
    drains: 0,
    closed,
    onData: chunk => void data.push(Buffer.from(chunk)),
    onDrain: () => void recorder.drains++,
    onClose,
    async bytes(count) {
      while (Buffer.concat(data).length < count) await delay(2)
      return Buffer.concat(data)
    }
  }
  return recorder
}

/** Accepts the upgrade and leaves the raw socket to the test. */
async function accept(socket: Socket): Promise<string> {
  let head = ''
  while (!head.includes('\r\n\r\n')) {
    head += ((await once(socket, 'data')) as [Buffer])[0].toString('latin1')
  }
  const key = /Sec-WebSocket-Key: (\S+)/.exec(head)![1]
  const digest = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nsec-websocket-accept: ${digest}\r\n\r\n`)
  return head
}

async function connected(
  context: TestContext
): Promise<{ client: WebSocketClient; server: Socket; recorder: Recorder; head: string }> {
  const accepted = Promise.withResolvers<{ server: Socket; head: string }>()
  const { port } = await listen(context, server => {
    void accept(server).then(head => accepted.resolve({ server, head }))
  })
  const recorder = record()
  const url = new URL(`ws://127.0.0.1:${port}/ws/chat?ED=1`)
  const client = await WebSocketClient.connect(
    url,
    { origin: 'https://example.com' },
    recorder,
    never
  )
  context.after(() => client.destroy())
  return { client, recorder, ...(await accepted.promise) }
}

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const { length } = payload
  if (length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, length]), payload])
  if (length < 65_536) {
    return Buffer.concat([Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]), payload])
  }
  const header = Buffer.alloc(10)
  header[0] = 0x80 | opcode
  header[1] = 127
  header.writeUInt32BE(length, 6)
  return Buffer.concat([header, payload])
}

function unmask(frame: Buffer): { opcode: number; payload: Buffer } {
  const start = (frame[1] & 0x7f) === 126 ? 4 : 2
  assert.equal(frame[1] & 0x80, 0x80, 'client frames must be masked')
  const mask = frame.subarray(start, start + 4)
  const payload = Buffer.from(frame.subarray(start + 4))
  for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3]
  return { opcode: frame[0] & 0x0f, payload }
}

test('sends the upgrade request with path, query and origin', async context => {
  const { head } = await connected(context)
  assert.match(head, /^GET \/ws\/chat\?ED=1 HTTP\/1\.1\r\n/)
  assert.match(head, /\r\nOrigin: https:\/\/example\.com\r\n/)
  assert.match(head, /\r\nSec-WebSocket-Version: 13\r\n/)
})

test('delivers payloads of every length encoding', async context => {
  const { server, recorder } = await connected(context)
  const payloads = [1, 125, 126, 65_535, 65_536, 200_000].map(size => randomBytes(size))
  server.write(Buffer.concat(payloads.map(payload => serverFrame(2, payload))))
  const expected = Buffer.concat(payloads)
  assert.ok((await recorder.bytes(expected.length)).equals(expected))
  assert.ok(recorder.drains > 0)
})

test('accepts headers and payloads cut at any byte', async context => {
  const { server, recorder } = await connected(context)
  const payload = randomBytes(300)
  const stream = Buffer.concat([
    serverFrame(2, payload.subarray(0, 150)),
    serverFrame(9, Buffer.from('hi')),
    serverFrame(0, payload.subarray(150))
  ])
  for (let offset = 0; offset < stream.length; offset += 7) {
    server.write(stream.subarray(offset, offset + 7))
    if (offset % 35 === 0) await delay(1)
  }
  assert.ok((await recorder.bytes(payload.length)).equals(payload))
})

test('masks what it sends', async context => {
  const { client, server } = await connected(context)
  const payload = randomBytes(500)
  client.send(payload.length, (frame, offset) => frame.set(payload, offset))
  const [chunk] = (await once(server, 'data')) as [Buffer]
  const { opcode, payload: received } = unmask(chunk)
  assert.equal(opcode, 2)
  assert.ok(received.equals(payload))
  assert.ok(!chunk.subarray(8).equals(payload))
})

test('answers pings with the same payload', async context => {
  const { server } = await connected(context)
  server.write(serverFrame(9, Buffer.from('beat')))
  const [chunk] = (await once(server, 'data')) as [Buffer]
  assert.deepEqual(unmask(chunk), { opcode: 10, payload: Buffer.from('beat') })
})

test('completes the closing handshake started by the server', async context => {
  const { server, recorder } = await connected(context)
  server.write(serverFrame(8, Buffer.from([0x03, 0xe8])))
  const [chunk] = (await once(server, 'data')) as [Buffer]
  assert.equal(unmask(chunk).opcode, 8)
  server.end()
  assert.equal(await recorder.closed, undefined)
})

test('reports the error when a frame is invalid', async context => {
  const { server, recorder } = await connected(context)
  server.write(Buffer.from([0x82, 0x81, 0, 0, 0, 0, 1]))
  assert.equal((await recorder.closed)?.message, 'Invalid WebSocket frame')
})

test('delivers data that arrives with the upgrade response', async context => {
  const { port } = await listen(context, socket => {
    socket.cork()
    void accept(socket).then(() => {
      socket.write(serverFrame(2, Buffer.from('early')))
      socket.uncork()
    })
  })
  const recorder = record()
  const url = new URL(`ws://127.0.0.1:${port}/`)
  const client = await WebSocketClient.connect(url, {}, recorder, never)
  context.after(() => client.destroy())
  assert.equal((await recorder.bytes(5)).toString(), 'early')
})

test('rejects when the server does not upgrade', async context => {
  const { port } = await listen(context, socket => {
    socket.once('data', () => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'))
  })
  await assert.rejects(
    WebSocketClient.connect(new URL(`ws://127.0.0.1:${port}/`), {}, record(), never),
    { code: 'CONNECTION_FAILED', message: 'The server answered "HTTP/1.1 403 Forbidden"' }
  )
})

test('rejects a wrong accept key', async context => {
  const { port } = await listen(context, socket => {
    socket.once('data', () =>
      socket.write('HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: nope\r\n\r\n')
    )
  })
  await assert.rejects(
    WebSocketClient.connect(new URL(`ws://127.0.0.1:${port}/`), {}, record(), never),
    /invalid WebSocket accept key/
  )
})

test('rejects when nobody listens', async () => {
  await assert.rejects(WebSocketClient.connect(new URL('ws://127.0.0.1:1/'), {}, record(), never), {
    code: 'CONNECTION_FAILED'
  })
})

test('gives up when the signal aborts', async context => {
  const { port } = await listen(context, () => undefined)
  const controller = new AbortController()
  const attempt = WebSocketClient.connect(
    new URL(`ws://127.0.0.1:${port}/`),
    {},
    record(),
    controller.signal
  )
  setTimeout(() => controller.abort(new Error('enough')), 20)
  await assert.rejects(attempt, { code: 'CONNECTION_FAILED' })
})

for (const scheme of ['ws', 'wss']) {
  const tls = scheme === 'wss'
  const proxies = {
    direct: () => Promise.resolve(undefined),
    'HTTP proxy': async (context: TestContext) => {
      const { port } = await startHttpProxy(context, { credentials: 'ana:s3cret:x' })
      return `http://ana:s3cret%3Ax@127.0.0.1:${port}`
    },
    'SOCKS5 proxy': async (context: TestContext) => {
      const { port } = await startSocksProxy(context, { credentials: 'ana:pass' })
      return `socks5://ana:pass@127.0.0.1:${port}`
    },
    'anonymous SOCKS5 proxy': async (context: TestContext) => {
      const { port } = await startSocksProxy(context)
      return `socks5://127.0.0.1:${port}`
    }
  }
  for (const [name, start] of Object.entries(proxies)) {
    test(`exchanges data over ${scheme}, ${name}`, async context => {
      const { port } = await listen(
        context,
        socket => {
          void accept(socket).then(() => {
            socket.on('data', chunk => {
              socket.write(serverFrame(2, unmask(chunk).payload))
            })
          })
        },
        { tls }
      )
      const recorder = record()
      const client = await WebSocketClient.connect(
        new URL(`${scheme}://localhost:${port}/`),
        { ca: certificate, proxy: await start(context) },
        recorder,
        never
      )
      client.send(5, (frame, offset) => frame.write('hello', offset))
      assert.equal((await recorder.bytes(5)).toString(), 'hello')
      client.close()
      assert.equal(await recorder.closed, undefined)
    })
  }
}

test('reports what the proxy answered', async context => {
  const { port } = await startHttpProxy(context, { credentials: 'ana:pass' })
  await assert.rejects(
    WebSocketClient.connect(
      new URL('ws://127.0.0.1:1/'),
      { proxy: `http://ana:wrong@127.0.0.1:${port}` },
      record(),
      never
    ),
    { code: 'CONNECTION_FAILED', message: 'The proxy refused with status 407' }
  )
  const socks = await startSocksProxy(context, { credentials: 'ana:pass' })
  await assert.rejects(
    WebSocketClient.connect(
      new URL('ws://127.0.0.1:1/'),
      { proxy: `socks5://ana:wrong@127.0.0.1:${socks.port}` },
      record(),
      never
    ),
    { code: 'CONNECTION_FAILED', message: 'The proxy rejected the credentials' }
  )
})
