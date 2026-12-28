import {
  Agent,
  request,
  type ClientRequestArgs,
  type IncomingMessage,
  type OutgoingHttpHeaders
} from 'node:http'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ArgoticError } from '../errors.ts'
import { dial, type DialOptions } from './dial.ts'

const CONNECT_TIMEOUT_MS = 20_000
const STALL_TIMEOUT_MS = 30_000
/** The servers where WhatsApp keeps the files close them after 70 seconds. */
const IDLE_CONNECTION_MS = 60_000
const MAX_REDIRECTS = 5

export interface HttpRequest {
  method?: 'GET' | 'POST'
  headers?: OutgoingHttpHeaders
  body?: AsyncIterable<Uint8Array>
  /** Interrupts the request, and also the body of the answer. */
  signal?: AbortSignal
}

/** Opens connections as the one with the chat server, so they go through the same proxy. */
class DialAgent extends Agent {
  // What `request` checks and completes the address with.
  readonly protocol: string
  readonly defaultPort: number
  readonly #dialing: DialOptions

  constructor(protocol: 'http:' | 'https:', dialing: DialOptions) {
    super({ keepAlive: true, timeout: IDLE_CONNECTION_MS })
    this.protocol = protocol
    this.defaultPort = protocol === 'https:' ? 443 : 80
    this.#dialing = dialing
  }

  override createConnection(
    { host, port }: ClientRequestArgs,
    callback?: (error: Error | null, connection: Duplex) => void
  ): undefined {
    const target = { host: host!, port: Number(port), secure: this.protocol === 'https:' }
    dial(target, this.#dialing, AbortSignal.timeout(CONNECT_TIMEOUT_MS)).then(
      socket => callback?.(null, socket),
      (error: Error) => callback?.(error, undefined!)
    )
  }
}

/** The little of HTTP that WhatsApp needs apart from the chat connection. */
export class HttpClient {
  private readonly plain: DialAgent
  private readonly secure: DialAgent

  constructor(dialing: DialOptions) {
    this.plain = new DialAgent('http:', dialing)
    this.secure = new DialAgent('https:', dialing)
  }

  /** Resolves when the headers of the answer arrive, whatever its status is. */
  async send(url: URL, options: HttpRequest = {}): Promise<IncomingMessage> {
    const { method, headers, body, signal } = options
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ArgoticError('INVALID_ARGUMENT', `Files cannot be read from "${url.protocol}"`)
    }
    const agent = url.protocol === 'https:' ? this.secure : this.plain
    const outgoing = request(url, { agent, method, headers, signal, timeout: STALL_TIMEOUT_MS })
    try {
      const answer = await new Promise<IncomingMessage>((resolve, reject) => {
        outgoing.once('response', resolve)
        // These stay after the answer, because the connection can fail while the body still leaves.
        outgoing.on('error', reject)
        outgoing.on('timeout', () => outgoing.destroy(new Error(`${url.host} does not answer`)))
        if (body) pipeline(body, outgoing).catch(reject)
        else outgoing.end()
      })
      outgoing.setTimeout(0)
      return answer
    } catch (error) {
      const wasClosed = (error as NodeJS.ErrnoException).code === 'ECONNRESET'
      // The server got tired of an idle connection just when it was going to be used again.
      if (wasClosed && outgoing.reusedSocket && !body) return this.send(url, options)
      throw error
    }
  }

  /** Asks for a page or a file, wherever it was moved to. */
  async get(url: URL, options?: Pick<HttpRequest, 'headers' | 'signal'>): Promise<IncomingMessage> {
    let address = url
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const answer = await this.send(address, options)
      const { headers, statusCode = 0 } = answer
      if (statusCode < 300 || statusCode > 399 || !headers.location) return answer
      answer.destroy()
      address = new URL(headers.location, address)
    }
    throw new ArgoticError('CONNECTION_FAILED', `${url.host} redirects too many times`)
  }

  /** Closes the connections that were kept to be used again. */
  close(): void {
    this.plain.destroy()
    this.secure.destroy()
  }
}

/** The body of an answer. Waiting for the server has a limit; waiting for who reads it does not. */
export async function* bodyOf(answer: IncomingMessage): AsyncGenerator<Buffer> {
  const pieces = answer[Symbol.asyncIterator]() as AsyncIterator<Buffer, undefined>
  try {
    for (;;) {
      const timer = setTimeout(
        () => answer.destroy(new Error('The server stopped sending')),
        STALL_TIMEOUT_MS
      )
      const { done, value } = await pieces.next().finally(() => clearTimeout(timer))
      if (done) return
      yield value
    }
  } finally {
    answer.destroy()
  }
}
