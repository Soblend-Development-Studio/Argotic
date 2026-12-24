import { once } from 'node:events'
import { connect } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadArgotic } from './libraries.ts'
import { summarize } from './statistics.ts'

/**
 * What the network and the servers of WhatsApp add, which does not depend on any library. It does
 * not need an account: it goes as far as the server offers a QR code.
 */
const TIMES = 10
const HOST = 'web.whatsapp.com'

const { Client, memoryStore } = await loadArgotic('index.js')

const roundTrip: number[] = []
const untilQr: number[] = []
for (let time = 0; time < TIMES; time++) {
  roundTrip.push(await measureRoundTrip())
  untilQr.push(await measureQr())
  await sleep(1000)
}
print('Opening a TCP connection, which is one round trip', roundTrip)
print('From connect() to the first QR code', untilQr)

async function measureRoundTrip(): Promise<number> {
  const startedAt = performance.now()
  const socket = connect({ host: HOST, port: 443 })
  let resolvedAt = startedAt
  socket.once('lookup', () => (resolvedAt = performance.now()))
  await once(socket, 'connect')
  const elapsed = performance.now() - resolvedAt
  socket.destroy()
  return elapsed
}

async function measureQr(): Promise<number> {
  const client = new Client({ store: memoryStore() })
  const scannable = once(client, 'qr')
  const startedAt = performance.now()
  client.connect().catch(() => undefined)
  await scannable
  const elapsed = performance.now() - startedAt
  await client.close()
  return elapsed
}

function print(what: string, samples: readonly number[]): void {
  const { p50, max } = summarize(samples)
  console.log(`${what}: median ${p50.toFixed(0)} ms, maximum ${max.toFixed(0)} ms`)
}
