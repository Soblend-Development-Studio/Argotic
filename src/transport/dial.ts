import { connect as connectTcp, isIP, type OnReadOpts, type Socket } from 'node:net'
import { connect as connectTls, type ConnectionOptions } from 'node:tls'
import { ArgoticError } from '../errors.ts'

export interface DialOptions {
  /** `http://`, `https://` or `socks5://`, with optional credentials. */
  proxy?: string
  /** Extra certificate authorities, for servers with a private certificate. */
  ca?: string | Buffer
}

export interface DialTarget {
  host: string
  port: number
  secure: boolean
  /** Receives the data instead of the "data" event, without allocating a buffer per read. */
  onread?: OnReadOpts
}

/** Opens a TCP or TLS connection, through a proxy if there is one. */
export async function dial(
  target: DialTarget,
  options: DialOptions,
  signal: AbortSignal
): Promise<Socket> {
  const { host, port, secure, onread } = target
  const tunnel = options.proxy
    ? await openTunnel(new URL(options.proxy), host, port, signal)
    : undefined
  if (!secure) return tunnel ?? opened(connectTcp({ host, port, onread }), 'connect', signal)
  // The typings leave out "onread", which TLS sockets accept too.
  const settings: ConnectionOptions & { onread?: OnReadOpts } = {
    ...(tunnel ? { socket: tunnel } : { host, port }),
    servername: isIP(host) ? undefined : host,
    ca: options.ca,
    ALPNProtocols: ['http/1.1'],
    onread
  }
  return opened(connectTls(settings), 'secureConnect', signal)
}

function opened<T extends Socket>(socket: T, event: string, signal: AbortSignal): Promise<T> {
  // What is small, as the end of a file, would wait for the other side to confirm the rest.
  socket.setNoDelay(true)
  return new Promise((resolve, reject) => {
    const settle = () => {
      socket.off(event, succeed)
      socket.off('error', fail)
      signal.removeEventListener('abort', abort)
    }
    const succeed = () => {
      settle()
      resolve(socket)
    }
    const fail = (cause: Error) => {
      settle()
      socket.destroy()
      reject(new ArgoticError('CONNECTION_FAILED', `Cannot connect: ${cause.message}`, { cause }))
    }
    const abort = () => fail(signal.reason as Error)
    if (signal.aborted) {
      abort()
      return
    }
    socket.once(event, succeed)
    socket.once('error', fail)
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function openTunnel(
  proxy: URL,
  host: string,
  port: number,
  signal: AbortSignal
): Promise<Socket> {
  const { protocol } = proxy
  const isHttp = protocol === 'http:' || protocol === 'https:'
  if (!isHttp && protocol !== 'socks5:' && protocol !== 'socks5h:') {
    throw new ArgoticError('INVALID_ARGUMENT', `Unsupported proxy protocol "${protocol}"`)
  }
  const socket = await dial(
    {
      host: proxy.hostname,
      port: Number(proxy.port || (protocol === 'https:' ? 443 : isHttp ? 80 : 1080)),
      secure: protocol === 'https:'
    },
    {},
    signal
  )
  const abort = () => socket.destroy(signal.reason as Error)
  signal.addEventListener('abort', abort, { once: true })
  const reader = new HandshakeReader(socket)
  try {
    if (isHttp) await connectThroughHttp(reader, socket, proxy, host, port)
    else await connectThroughSocks(reader, socket, proxy, host, port)
    reader.release()
    return socket
  } catch (cause) {
    socket.destroy()
    if (cause instanceof ArgoticError) throw cause
    throw new ArgoticError('CONNECTION_FAILED', 'The proxy closed the connection', { cause })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

async function connectThroughHttp(
  reader: HandshakeReader,
  socket: Socket,
  proxy: URL,
  host: string,
  port: number
): Promise<void> {
  const authority = `${host}:${port}`
  const authorization = proxy.username
    ? `Proxy-Authorization: Basic ${Buffer.from(credentials(proxy).join(':')).toString('base64')}\r\n`
    : ''
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization}\r\n`)
  const response = await reader.readUntil('\r\n\r\n')
  const status = /^HTTP\/1\.\d (\d{3})/.exec(response)?.[1]
  if (status !== '200') {
    throw new ArgoticError('CONNECTION_FAILED', `The proxy refused with status ${status}`)
  }
}

/** RFC 1928, with the username and password method of RFC 1929. */
async function connectThroughSocks(
  reader: HandshakeReader,
  socket: Socket,
  proxy: URL,
  host: string,
  port: number
): Promise<void> {
  const authenticate = proxy.username !== ''
  socket.write(Buffer.from(authenticate ? [5, 2, 0, 2] : [5, 1, 0]))
  const [, method] = await reader.read(2)
  if (method === 2) {
    const [user, password] = credentials(proxy).map(text => Buffer.from(text))
    socket.write(
      Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password])
    )
    const [, status] = await reader.read(2)
    if (status !== 0) {
      throw new ArgoticError('CONNECTION_FAILED', 'The proxy rejected the credentials')
    }
  } else if (method !== 0) {
    throw new ArgoticError('CONNECTION_FAILED', 'The proxy requires another authentication method')
  }

  const name = Buffer.from(host)
  const request = Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.alloc(2)])
  request.writeUInt16BE(port, request.length - 2)
  socket.write(request)
  const [, reply, , addressType] = await reader.read(4)
  if (reply !== 0) {
    throw new ArgoticError('CONNECTION_FAILED', `The proxy refused with SOCKS code ${reply}`)
  }
  const addressLength = addressType === 1 ? 4 : addressType === 4 ? 16 : (await reader.read(1))[0]
  await reader.read(addressLength + 2)
}

function credentials(proxy: URL): [string, string] {
  return [decodeURIComponent(proxy.username), decodeURIComponent(proxy.password)]
}

/** Reads the few bytes a proxy answers with, leaving the rest in the socket. */
class HandshakeReader {
  private readonly socket: Socket
  private failure: Error | undefined
  private wake: (() => void) | undefined
  private readonly onReadable = () => this.wake?.()
  private readonly onEnd = (error?: Error) => {
    this.failure = error ?? new Error('Connection closed')
    this.wake?.()
  }

  constructor(socket: Socket) {
    this.socket = socket
    socket.on('readable', this.onReadable)
    socket.on('error', this.onEnd)
    socket.on('end', this.onEnd)
  }

  async read(length: number): Promise<Buffer> {
    for (;;) {
      const chunk = this.socket.read(length) as Buffer | null
      if (chunk !== null && chunk.length === length) return chunk
      if (this.failure) throw this.failure
      await new Promise<void>(resolve => (this.wake = resolve))
    }
  }

  async readUntil(terminator: string): Promise<string> {
    let text = ''
    while (!text.endsWith(terminator)) {
      if (text.length > 16_384) throw new Error('Response headers are too long')
      text += (await this.read(1)).toString('latin1')
    }
    return text
  }

  release(): void {
    this.socket.off('readable', this.onReadable)
    this.socket.off('error', this.onEnd)
    this.socket.off('end', this.onEnd)
  }
}
