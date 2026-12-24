import { ArgoticError } from '../errors.ts'
import { Limiter } from '../limiter.ts'
import { Client } from './client.ts'
import type { ClientOptions } from './options.ts'

export interface SessionManagerOptions extends Omit<ClientOptions, 'session'> {
  /** Prepares each client before it connects: its listeners, its middleware, its plugins… */
  setup?: (client: Client) => void
  /** Sessions that can be connecting at once. By default, 10. */
  concurrency?: number
}

/** Many accounts in one process. They share the store and nothing else. */
export class SessionManager implements Iterable<Client> {
  private readonly options: ClientOptions
  private readonly setup: ((client: Client) => void) | undefined
  private readonly clients = new Map<string, Client>()
  private readonly turns: Limiter

  constructor({ setup, concurrency = 10, ...options }: SessionManagerOptions) {
    if (!(concurrency >= 1)) {
      throw new ArgoticError('INVALID_ARGUMENT', 'The option "concurrency" cannot be less than 1')
    }
    this.options = options
    this.setup = setup
    this.turns = new Limiter(concurrency)
  }

  get size(): number {
    return this.clients.size
  }

  [Symbol.iterator](): MapIterator<Client> {
    return this.clients.values()
  }

  /**
   * Connects every session in the store. Resolves when all of them are connected or cannot be, which
   * the `connection` events of each one tell.
   */
  async start(): Promise<void> {
    const names = await this.options.store.sessions()
    await Promise.all(names.map(name => this.connect(this.open(name))))
  }

  /** The client of a session, which can be a new one. It has to be connected. */
  open(session: string): Client {
    const known = this.clients.get(session)
    if (known) return known
    const client = new Client({ ...this.options, session })
    this.setup?.(client)
    this.clients.set(session, client)
    return client
  }

  get(session: string): Client | undefined {
    return this.clients.get(session)
  }

  /** Closes a client and forgets it. What it has in the store remains there. */
  async close(session: string): Promise<void> {
    const client = this.clients.get(session)
    this.clients.delete(session)
    await client?.close()
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.keys()].map(session => this.close(session)))
  }

  /** Only the first attempt takes a turn, so the ones that cannot connect do not stop the rest. */
  private async connect(client: Client): Promise<void> {
    let opened: Promise<void> | undefined
    await this.turns.run(() => {
      const attempt = Promise.withResolvers<void>()
      client.on('connection', function listen({ status }) {
        if (status === 'connecting') return
        client.off('connection', listen)
        attempt.resolve()
      })
      opened = client.connect().catch(() => attempt.resolve())
      return attempt.promise
    })
    await opened
  }
}
