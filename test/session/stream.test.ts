import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SERVER_JID } from '../../src/binary/jid.ts'
import { childrenOf, node } from '../../src/binary/node.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { createSession, pairSession, startServer, until } from '../support/session.ts'
import { slowStore } from '../support/store.ts'

for (const [name, store] of [
  ['synchronous', memoryStore()],
  ['asynchronous', slowStore(memoryStore())]
] as const) {
  test(`gets what arrived while it was away, in batches (${name} store)`, async context => {
    const server = await startServer(context)
    const phone = server.phone('5215550001')
    const away = createSession(context, server, { store })
    const session = await pairSession(away, phone)
    await session.stop()

    const device = phone.devices.get(1)!
    for (let index = 0; index < 250; index++) {
      device.deliver(server.notification('w:gp2', '1@g.us', [node('n', { index: `${index}` })]))
    }
    const received: string[] = []
    session.onNotification('w:gp2', {
      process: notice => {
        received.push(childrenOf(notice)[0].attrs.index!)
        away.log.push(notice.attrs.offline === undefined ? 'live' : 'offline')
      }
    })
    away.log.length = 0
    await session.start()
    await until(() => away.log.includes('caughtUp') && device.unacknowledged.size === 0)
    assert.deepEqual(
      received,
      Array.from({ length: 250 }, (_, index) => String(index))
    )
    assert.equal(away.log.indexOf('open'), 1, 'it is open before anything arrives')

    device.deliver(server.notification('w:gp2', '1@g.us', [node('n', { index: 'x' })]))
    await until(() => received.at(-1) === 'x' && device.unacknowledged.size === 0)
    assert.equal(away.log.at(-1), 'live')
    assert.deepEqual(away.errors, [])
  })
}

test('a handler that fails is reported and does not block the queue', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const failing = createSession(context, server)
  const session = await pairSession(failing, phone)
  const device = phone.devices.get(1)!
  session.onNotification('bad', {
    process: () => {
      throw new TypeError('boom')
    }
  })
  session.onNotification('worse', { process: () => Promise.reject(new TypeError('bang')) })
  device.deliver(server.notification('bad', SERVER_JID, []))
  device.deliver(server.notification('worse', SERVER_JID, []))
  device.deliver(server.notification('unknown', SERVER_JID, []))
  await until(() => device.unacknowledged.size === 0)
  assert.deepEqual(
    failing.errors.map(({ code, cause }) => [code, (cause as Error).message]),
    [
      ['DECODE_FAILED', 'boom'],
      ['DECODE_FAILED', 'bang']
    ]
  )
  assert.equal(session.isOpen, true)
})

test('reconnects when the server stops answering', async context => {
  const { setTimeout: realTimeout } = globalThis
  const pause = () => new Promise(resolve => realTimeout(resolve, 10))
  // Short steps with a pause between them, so that the server can answer to the pings.
  const pass = async (totalMs: number) => {
    for (let elapsed = 0; elapsed < totalMs; elapsed += 4000) {
      await pause()
      context.mock.timers.tick(4000)
    }
  }
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const mute = createSession(context, server)
  context.mock.timers.enable({ apis: ['setTimeout'] })
  await pairSession(mute, phone)
  while (!mute.log.includes('caughtUp')) await pause()
  const { connection } = phone.devices.get(1)!
  await pass(120_000)
  assert.equal(mute.states.at(-1)?.status, 'open')

  connection!.send = () => undefined
  await pass(60_000)
  const retry = mute.states.find(state => state.status === 'reconnecting')
  assert.equal(retry?.reason?.code, 'CONNECTION_TIMEOUT')
})
