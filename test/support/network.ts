import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import type { TestContext } from 'node:test'

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url))

export const certificate = fixture('localhost.crt')

export interface Listener {
  port: number
  sockets: Socket[]
}

/** Starts a TCP or TLS server that stops when the test ends. */
export async function listen(
  context: TestContext,
  onSocket: (socket: Socket) => void,
  options: { tls?: boolean } = {}
): Promise<Listener> {
  const sockets: Socket[] = []
  const accept = (socket: Socket) => {
    sockets.push(socket)
    socket.on('error', () => socket.destroy())
    onSocket(socket)
  }
  const server: Server = options.tls
    ? createTlsServer({ key: fixture('localhost.key'), cert: certificate }, accept)
    : createServer(accept)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { port: (server.address() as AddressInfo).port, sockets }
}

export interface ProxyLog {
  port: number
  requests: string[]
}

/** HTTP proxy that only understands CONNECT. */
export async function startHttpProxy(
  context: TestContext,
  options: { tls?: boolean; credentials?: string } = {}
): Promise<ProxyLog> {
  const requests: string[] = []
  const { port } = await listen(
    context,
    socket => {
      let head = ''
      const read = (chunk: Buffer) => {
        head += chunk.toString('latin1')
        if (!head.includes('\r\n\r\n')) return
        socket.off('data', read)
        const authority = /^CONNECT (\S+) /.exec(head)![1]
        const expected = options.credentials
          ? `Basic ${Buffer.from(options.credentials).toString('base64')}`
          : undefined
        if (expected && !head.includes(expected)) {
          socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
          return
        }
        requests.push(authority)
        const [host, targetPort] = authority.split(':')
        join(socket, connect(Number(targetPort), host), () =>
          socket.write('HTTP/1.1 200 Connection established\r\nVia: test\r\n\r\n')
        )
      }
      socket.on('data', read)
    },
    options
  )
  return { port, requests }
}

/** SOCKS5 proxy for domain names, with optional username and password. */
export async function startSocksProxy(
  context: TestContext,
  options: { credentials?: string } = {}
): Promise<ProxyLog> {
  const requests: string[] = []
  const { port } = await listen(context, socket => {
    void serveSocks(socket, options.credentials, requests)
  })
  return { port, requests }
}

async function serveSocks(
  socket: Socket,
  credentials: string | undefined,
  requests: string[]
): Promise<void> {
  const next = async () => ((await once(socket, 'data')) as [Buffer])[0]
  await next()
  socket.write(Buffer.from([5, credentials ? 2 : 0]))
  if (credentials) {
    const login = await next()
    const user = login.subarray(2, 2 + login[1]).toString()
    const password = login.subarray(3 + login[1]).toString()
    const accepted = `${user}:${password}` === credentials
    socket.write(Buffer.from([1, accepted ? 0 : 1]))
    if (!accepted) return
  }
  const request = await next()
  const host = request.subarray(5, 5 + request[4]).toString()
  const port = request.readUInt16BE(5 + request[4])
  requests.push(`${host}:${port}`)
  join(socket, connect(port, host), () =>
    socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
  )
}

function join(client: Socket, target: Socket, onConnect: () => void): void {
  target.on('error', () => client.destroy())
  client.on('close', () => target.destroy())
  target.on('connect', () => {
    onConnect()
    client.pipe(target)
    target.pipe(client)
  })
}
