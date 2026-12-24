import { once } from 'node:events'
import type { TestContext } from 'node:test'
import { Client, memoryStore, type ClientEvents, type ClientOptions } from '../../src/index.ts'
import type { MockPhone, MockServer } from '../../src/testing/index.ts'

const EVENT_TIMEOUT_MS = 3000

export function createClient(
  context: TestContext,
  server: MockServer,
  options: Partial<ClientOptions> = {}
): Client {
  const client = new Client({
    store: memoryStore(),
    server,
    reconnect: { minDelayMs: 1, maxDelayMs: 10 },
    ...options
  })
  context.after(() => client.close())
  return client
}

/** Connects a client for the first time, and scans its code with the phone. */
export async function linkClient(client: Client, phone: MockPhone): Promise<Client> {
  client.once('qr', ({ text }) => phone.scan(text))
  await client.connect()
  return client
}

/** Resolves with the next event of a kind. */
export async function next<Name extends keyof ClientEvents>(
  client: Client,
  name: Name
): Promise<ClientEvents[Name][0]> {
  const [event] = (await once(client, name, {
    signal: AbortSignal.timeout(EVENT_TIMEOUT_MS)
  })) as ClientEvents[Name]
  return event
}
