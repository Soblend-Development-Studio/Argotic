import { setTimeout as sleep } from 'node:timers/promises'
import { OPENERS, connectTo } from '../clients/index.ts'
import type { BenchClient, Storage } from '../clients/client.ts'
import type { LibraryName } from '../libraries.ts'
import { RemoteServer } from '../server/remote.ts'
import { SocketClock } from '../socket-clock.ts'
import type { Measures } from './scenario.ts'

export const BOT = '5215550000001'

/** Those who write to the bot. */
export function people(count: number): string[] {
  return Array.from({ length: count }, (_, index) => String(5_215_550_001_000 + index))
}

export interface ConversationOptions {
  storage: Storage
  people: number
  warmUp: number
  turns: number
}

/**
 * Somebody writes, the bot answers as soon as it knows, and only then does the next one write.
 *
 * `inbound` goes from the arrival of a message at the socket until its event, and `outbound` from
 * the call that sends the answer until it is written to the socket. In milliseconds.
 */
export async function measureConversation(
  library: LibraryName,
  options: ConversationOptions
): Promise<Measures> {
  const clock = new SocketClock()
  const server = await RemoteServer.start()
  const connect = await OPENERS[library](options.storage)
  let inbound: number[] = []
  let outbound: number[] = []
  const client: BenchClient = await connectTo(server, connect, BOT, (chat, text) => {
    inbound.push(performance.now() - clock.readAt)
    const written = clock.nextMessage()
    const calledAt = performance.now()
    client.send(chat, `Recibido: ${text}`)
    written.then(at => outbound.push(at - calledAt))
  })
  await sleep(1000)
  const others = people(options.people)
  await server.ask('converse', BOT, others, options.warmUp)
  inbound = []
  outbound = []
  await server.ask('converse', BOT, others, options.turns)
  await client.close()
  await server.stop()
  return { inbound, outbound }
}
