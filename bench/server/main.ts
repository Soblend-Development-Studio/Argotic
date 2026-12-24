import { setTimeout as sleep } from 'node:timers/promises'
import type { BinaryNode } from '../../src/binary/node.ts'
import { loadArgotic } from '../libraries.ts'
import type { Operations, Request, Response } from './operations.ts'

/** What a person writes: longer than a greeting, and shorter than a paragraph. */
const TEXT = 'Hola, quería saber si todavía queda alguna mesa libre para cenar mañana a las nueve.'

/** Messages of a flood that are on their way at the same time. */
const WINDOW = 1000

const { MockServer } = await loadArgotic('testing/index.js')
const server = await MockServer.start()
const switchboard = server['switchboard']
const route = switchboard.route.bind(switchboard)

let areReceiptsDropped = false
let absorbing: { left: number; finished: PromiseWithResolvers<void> } | undefined
const floods = new Map<string, BinaryNode[]>()

switchboard.route = (stanza, endpoint, phone) => {
  if (stanza.tag === 'receipt' && areReceiptsDropped) return undefined
  if (stanza.tag !== 'message' || !absorbing || endpoint === phone) {
    return route(stanza, endpoint, phone)
  }
  if (--absorbing.left === 0) absorbing.finished.resolve()
  const { id, to: from } = stanza.attrs
  const t = String(Math.floor(Date.now() / 1000))
  return { tag: 'ack', attrs: { class: 'message', id, from, t }, content: undefined }
}

const operations: Operations = {
  describe: () => ({ url: server.url, rootKey: server.rootKey.toString('base64') }),

  link: (number, qr) => server.phone(number).scan(qr),

  // In WhatsApp a receipt arrives long after its message was processed. Here it would arrive in the
  // middle, and what it costs would be measured as a part of the message.
  async converse(bot, people, turns) {
    areReceiptsDropped = true
    const phones = people.map(number => server.phone(number))
    for (let turn = 0; turn < turns; turn++) {
      const phone = phones[turn % phones.length]
      await phone.send(server.phone(bot), TEXT)
      await phone.next('message', 20_000)
    }
    areReceiptsDropped = false
  },

  async prepareFlood(bot, people, count) {
    const phones = people.map(number => server.phone(number))
    const device = deviceOf(bot)
    const stanzas: BinaryNode[] = []
    const { deliver } = device
    device.deliver = stanza => void stanzas.push(stanza)
    for (let index = 0; index < count; index++) {
      await phones[index % phones.length].send(server.phone(bot), TEXT)
    }
    device.deliver = deliver
    floods.set(bot, stanzas)
  },

  async releaseFlood(bot) {
    const device = deviceOf(bot)
    const { unacknowledged } = device
    for (const stanza of floods.get(bot)!) {
      if (unacknowledged.size === WINDOW) await atMost(WINDOW / 2)
      device.deliver(stanza)
    }
    await atMost(0)

    async function atMost(count: number) {
      while (unacknowledged.size > count) await sleep(1)
    }
  },

  absorb(count) {
    absorbing = { left: count, finished: Promise.withResolvers() }
  },

  async absorbed() {
    await absorbing!.finished.promise
    absorbing = undefined
  }
}

function deviceOf(number: string) {
  return server.phone(number).devices.values().next().value!
}

process.on('message', ({ id, name, args }: Request) => {
  const operation = operations[name] as (...args: unknown[]) => unknown
  Promise.resolve()
    .then(() => operation(...args))
    .then(
      result => respond({ id, result }),
      (error: Error) => respond({ id, error: error.stack })
    )
})
process.on('disconnect', () => process.exit())
respond({ id: 0 })

function respond(response: Response): void {
  process.send!(response)
}
