import { setTimeout as sleep } from 'node:timers/promises'
import { OPENERS, connectTo } from '../clients/index.ts'
import type { BenchClient, Storage } from '../clients/client.ts'
import type { LibraryName } from '../libraries.ts'
import { RemoteServer } from '../server/remote.ts'
import { BOT, people } from './conversation.ts'
import type { Measures } from './scenario.ts'

export interface FloodOptions {
  storage: Storage
  people: number
  warmUp: number
  messages: number
  /** Messages that are being sent at the same time. */
  concurrency: number
}

interface Load {
  rate: number
  busy: number
  cpu: number
}

/**
 * As many messages as possible, first towards the client and then from it.
 *
 * - `Rate`: messages in a second. The simulated server works at the same time in the same machine,
 *   so the fastest clients spend a part of it waiting.
 * - `Busy`: milliseconds that each message keeps the event loop occupied, which is what limits how
 *   many messages fit in a process.
 * - `Cpu`: milliseconds of processor for each message, with every thread.
 */
export async function measureFlood(library: LibraryName, options: FloodOptions): Promise<Measures> {
  const { messages, concurrency } = options
  const server = await RemoteServer.start()
  const connect = await OPENERS[library](options.storage)
  const chats = new Set<string>()
  let onText = (chat: string) => {
    chats.add(chat)
    client.send(chat, 'Recibido')
  }
  const client: BenchClient = await connectTo(server, connect, BOT, chat => onText(chat))
  await sleep(1000)
  const others = people(options.people)
  await server.ask('converse', BOT, others, options.warmUp)

  await server.ask('prepareFlood', BOT, others, messages)
  const inbound = await measureLoad(messages, async () => {
    let received = 0
    const finished = Promise.withResolvers<void>()
    onText = () => {
      if (++received === messages) finished.resolve()
    }
    server.ask('releaseFlood', BOT)
    await finished.promise
  })
  await sleep(1000)

  await server.ask('absorb', messages)
  const outbound = await measureLoad(messages, async () => {
    const targets = [...chats]
    let sent = 0
    const sendSome = async () => {
      while (sent < messages) await client.send(targets[sent++ % targets.length], 'Hasta mañana')
    }
    await Promise.all(Array.from({ length: concurrency }, sendSome))
    await server.ask('absorbed')
  })
  await client.close()
  await server.stop()
  return {
    inboundRate: inbound.rate,
    inboundBusy: inbound.busy,
    inboundCpu: inbound.cpu,
    outboundRate: outbound.rate,
    outboundBusy: outbound.busy,
    outboundCpu: outbound.cpu
  }
}

async function measureLoad(messages: number, run: () => Promise<void>): Promise<Load> {
  const usage = process.cpuUsage()
  const utilization = performance.eventLoopUtilization()
  const startedAt = performance.now()
  await run()
  const elapsed = performance.now() - startedAt
  const { active } = performance.eventLoopUtilization(utilization)
  const { user, system } = process.cpuUsage(usage)
  return {
    rate: (messages * 1000) / elapsed,
    busy: active / messages,
    cpu: (user + system) / 1000 / messages
  }
}
