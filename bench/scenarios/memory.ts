import { setTimeout as sleep } from 'node:timers/promises'
import { OPENERS, connectTo } from '../clients/index.ts'
import type { BenchClient, Storage } from '../clients/client.ts'
import type { LibraryName } from '../libraries.ts'
import { RemoteServer } from '../server/remote.ts'
import { people } from './conversation.ts'
import type { Measures } from './scenario.ts'

/** Sessions that are linked at once. */
const AT_ONCE = 10

export interface MemoryOptions {
  storage: Storage
  sessions: number
  /** Those who talk with each session, and how many messages all of them send to it. */
  people: number
  turns: number
}

interface Memory {
  heap: number
  rss: number
}

/**
 * Many sessions in one process, after each of them has talked with some people. In bytes.
 *
 * What a session takes is what the process grows from the first ten to the last one, because the
 * first ones also bring what all of them share. `Heap` has the objects, with the buffers and the
 * memory of WebAssembly that they hold, and `Rss` is everything that the process takes from the
 * system.
 */
export async function measureMemory(
  library: LibraryName,
  { storage, sessions, turns, ...options }: MemoryOptions
): Promise<Measures> {
  const server = await RemoteServer.start()
  const empty = await measure()
  const connect = await OPENERS[library](storage)
  const loaded = await measure()

  const others = people(options.people)
  const clients: BenchClient[] = []
  const openUntil = async (count: number): Promise<Memory> => {
    while (clients.length < count) {
      const numbers = Array.from({ length: AT_ONCE }, (_, index) =>
        String(5_215_550_100_000 + clients.length + index)
      )
      const opened = numbers.map(async number => {
        const client: BenchClient = await connectTo(server, connect, number, chat => {
          client.send(chat, 'Recibido')
        })
        return client
      })
      clients.push(...(await Promise.all(opened)))
      for (const number of numbers) await server.ask('converse', number, others, turns)
    }
    await sleep(2000)
    return measure()
  }
  const first = await openUntil(AT_ONCE)
  const all = await openUntil(sessions)

  await Promise.all(clients.map(client => client.close()))
  await server.stop()
  return {
    libraryHeap: loaded.heap - empty.heap,
    libraryRss: loaded.rss - empty.rss,
    sessionHeap: (all.heap - first.heap) / (sessions - AT_ONCE),
    sessionRss: (all.rss - first.rss) / (sessions - AT_ONCE),
    totalRss: all.rss
  }
}

async function measure(): Promise<Memory> {
  for (let round = 0; round < 3; round++) {
    global.gc!()
    await sleep(100)
  }
  const { heapUsed, external, rss } = process.memoryUsage()
  return { heap: heapUsed + external, rss }
}
