import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SendQueue, type QueueOptions } from '../../src/client/send-queue.ts'
import { ArgoticError, QueryError } from '../../src/errors.ts'
import type { Priority } from '../../src/messages/dispatcher.ts'
import { createClient, linkClient } from '../support/client.ts'
import { startServer } from '../support/session.ts'

const settings: QueueOptions = { concurrency: 1, capacity: 100, retries: 2 }

/** A queue with a connection that opens and closes when it is told to. */
function createQueue(options: Partial<QueueOptions> = {}): {
  queue: SendQueue
  connection: { name: string; isOpen: boolean }
  open(): void
} {
  const connection = { name: 'main', isOpen: false }
  const queue = new SendQueue(connection, { ...settings, ...options })
  queue.follow({ status: 'connecting' })
  const open = () => {
    connection.isOpen = true
    queue.follow({ status: 'open' })
  }
  return { queue, connection, open }
}

const details = (priority: Priority = 'normal') => ({ id: 'id', chat: 'chat', priority })

function rejection(status: number): ArgoticError {
  return new ArgoticError('SEND_FAILED', 'rejected', { cause: new QueryError(status, '') })
}

function mockTimers(context: TestContext): void {
  context.mock.timers.enable({ apis: ['setTimeout'] })
}

test('sends first what has more priority, and in order what has the same', async () => {
  const { queue, open } = createQueue()
  const order: string[] = []
  const send = (name: string, priority: Priority) =>
    queue.dispatch(() => Promise.resolve(order.push(name)), details(priority))
  const sent = [
    send('low', 'low'),
    send('one', 'normal'),
    send('two', 'normal'),
    send('urgent', 'high'),
    send('three', 'normal')
  ]
  open()
  assert.deepEqual(await Promise.all(sent), [5, 2, 3, 1, 4])
  assert.deepEqual(order, ['urgent', 'one', 'two', 'three', 'low'])
})

test('respects the pace, after a burst', async () => {
  const { queue, open } = createQueue({ rate: { messages: 2, seconds: 0.1 }, concurrency: 10 })
  open()
  const startedAt = performance.now()
  const times = await Promise.all(
    Array.from({ length: 5 }, () =>
      queue.dispatch(() => Promise.resolve(performance.now() - startedAt), details())
    )
  )
  assert.ok(times[1] < 20, 'the first two leave together')
  for (const [index, expected] of [50, 100, 150].entries()) {
    const time = times[index + 2]
    assert.ok(time >= expected - 2 && time < expected + 40, `${time} is not about ${expected}`)
  }
})

test('sends again what failed because of the connection, in its place', async () => {
  const { queue, connection, open } = createQueue({ concurrency: 2 })
  const order: string[] = []
  let isLost = true
  const send = (name: string) =>
    queue.dispatch(() => {
      if (isLost) {
        connection.isOpen = false
        return Promise.reject(new ArgoticError('CONNECTION_CLOSED', 'lost'))
      }
      order.push(name)
      return Promise.resolve()
    }, details())
  open()
  connection.isOpen = false
  const sent = ['one', 'two', 'three'].map(send)
  open()
  await new Promise(resolve => setImmediate(resolve))
  isLost = false
  open()
  await Promise.all(sent)
  assert.deepEqual(order, ['one', 'two', 'three'])
})

test('waits for a busy server, but not more times than it was told', async context => {
  mockTimers(context)
  const { queue, open } = createQueue()
  open()
  let attempts = 0
  const failing = queue.dispatch(() => {
    attempts++
    return Promise.reject(rejection(503))
  }, details())
  const failed = assert.rejects(failing, { code: 'SEND_FAILED' })
  for (const [index, waitMs] of [1000, 2000].entries()) {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(attempts, index + 1)
    context.mock.timers.tick(waitMs - 1)
    assert.equal(attempts, index + 1)
    context.mock.timers.tick(1)
  }
  await failed
  assert.equal(attempts, 3)
})

test('waits as long as the server says', async context => {
  mockTimers(context)
  const { queue, open } = createQueue()
  open()
  let attempts = 0
  const sent = queue.dispatch(() => {
    if (++attempts > 1) return Promise.resolve('sent')
    return Promise.reject(new QueryError(429, 'rate-overlimit', { retryAfterMs: 30_000 }))
  }, details())
  await new Promise(resolve => setImmediate(resolve))
  context.mock.timers.tick(29_999)
  assert.equal(attempts, 1)
  context.mock.timers.tick(1)
  assert.equal(await sent, 'sent')
})

test('does not send again what the server does not want', async () => {
  const { queue, open } = createQueue()
  open()
  let attempts = 0
  const sent = queue.dispatch(() => {
    attempts++
    return Promise.reject(rejection(403))
  }, details())
  await assert.rejects(sent, { code: 'SEND_FAILED' })
  assert.equal(attempts, 1)
})

test('has a limit, and rejects what is waiting when it is closed', async () => {
  const { queue } = createQueue({ capacity: 2 })
  const waiting = [1, 2].map(() => queue.dispatch(() => Promise.resolve(), details()))
  await assert.rejects(
    queue.dispatch(() => Promise.resolve(), details()),
    { code: 'QUEUE_FULL' }
  )
  const reason = new ArgoticError('LOGGED_OUT', 'bye')
  const ready = queue.ready()
  queue.follow({ status: 'closed', reason })
  for (const sent of [...waiting, ready]) await assert.rejects(sent!, { code: 'LOGGED_OUT' })
  await assert.rejects(
    queue.dispatch(() => Promise.resolve(), details()),
    { code: 'LOGGED_OUT' }
  )
})

test('waits for what has already left before closing', async () => {
  const { queue, open } = createQueue()
  open()
  const answer = Promise.withResolvers<string>()
  const left = queue.dispatch(() => answer.promise, details())
  const waiting = queue.dispatch(() => Promise.resolve(), details())
  const failed = assert.rejects(waiting, { code: 'CONNECTION_CLOSED' })
  let isDrained = false
  const drained = queue.drain().then(() => (isDrained = true))
  await failed
  assert.equal(isDrained, false)
  answer.resolve('ok')
  assert.equal(await left, 'ok')
  await drained
})

test('sends once what has the same key', async context => {
  const server = await startServer(context)
  const [phone, ana, leo] = ['5215550001', '5215550002', '5215550003'].map(number =>
    server.phone(number)
  )
  const client = await linkClient(createClient(context, server), phone)
  const options = { idempotencyKey: 'pedido-1' }
  const [first, second] = await Promise.all([
    client.send(ana.jid, 'Tu pedido va en camino', options),
    client.send('5215550002', 'Tu pedido va en camino', options)
  ])
  assert.equal(first, second)
  const other = await client.send(leo.jid, 'Tu pedido va en camino', options)
  assert.notEqual(other.id, first.id)

  // Another process would not know that it was already sent, but would give it the same id.
  const again = await linkClient(createClient(context, server), phone)
  assert.equal((await again.send(ana.jid, 'Tu pedido va en camino', options)).id, first.id)
  await client.send(ana.jid, 'fin')
  const received = [await ana.next('message'), await ana.next('message')]
  assert.deepEqual(
    received.map(({ text }) => text),
    ['Tu pedido va en camino', 'fin']
  )
})
