import assert from 'node:assert/strict'
import { test } from 'node:test'
import { node, type BinaryNode } from '../../src/binary/node.ts'
import { StanzaQueue } from '../../src/session/queue.ts'

const stanza = (id: number) => node('message', { id: String(id) })
const turn = () => new Promise(resolve => setImmediate(resolve))

/**
 * Queue whose stanzas need the records named in `needs`, loaded when the test says so. Those in
 * `slow` hold the rest until their promise resolves.
 */
function createQueue(needs: Record<string, string[]>, slow: Record<string, Promise<void>> = {}) {
  const loaded = new Set<string>()
  const requests: string[][] = []
  const gates: PromiseWithResolvers<void>[] = []
  const log: string[] = []
  const queue = new StanzaQueue({
    prepare: stanzas => {
      // Each record is discovered after loading the previous one, like an address and its session.
      const missing = stanzas
        .map(({ attrs }) => needs[attrs.id!]?.find(record => !loaded.has(record)))
        .filter(record => record !== undefined)
      if (missing.length === 0) return undefined
      requests.push(missing)
      const gate = Promise.withResolvers<void>()
      gates.push(gate)
      return gate.promise.then(() => missing.forEach(record => loaded.add(record)))
    },
    process: ({ attrs }: BinaryNode) => {
      log.push(attrs.id!)
      return slow[attrs.id!]
    },
    onIdle: () => log.push('idle'),
    onPressure: high => log.push(high ? 'pause' : 'resume'),
    onFailure: error => log.push((error as Error).message)
  })
  return { queue, requests, gates, log }
}

test('processes at once what needs nothing', () => {
  const { queue, log } = createQueue({})
  queue.push(stanza(1))
  queue.push(stanza(2))
  assert.deepEqual(log, ['1', '2'])
})

test('keeps the order and loads together what is waiting', async () => {
  const { queue, requests, gates, log } = createQueue({ 1: ['a'], 3: ['b', 'c'], 4: ['d'] })
  for (const id of [1, 2, 3, 4]) queue.push(stanza(id))
  assert.deepEqual(requests, [['a']])
  gates[0].resolve()
  await turn()
  assert.deepEqual(requests, [['a'], ['b', 'd']])
  gates[1].resolve()
  await turn()
  assert.deepEqual(requests, [['a'], ['b', 'd'], ['c']])
  assert.deepEqual(log, [])
  gates[2].resolve()
  await turn()
  assert.deepEqual(log, ['1', '2', '3', '4', 'idle'])
  queue.push(stanza(5))
  assert.equal(log.at(-1), '5')
})

test('holds the rest while a stanza is being processed', async () => {
  const slow = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const { queue, gates, log } = createQueue(
    { 2: ['a'] },
    { 1: slow[0].promise, 3: slow[1].promise }
  )
  for (const id of [1, 2, 3, 4]) queue.push(stanza(id))
  assert.deepEqual(log, ['1'])
  slow[0].resolve()
  await turn()
  gates[0].resolve()
  await turn()
  assert.deepEqual(log, ['1', '2', '3'])
  queue.push(stanza(5))
  slow[1].resolve()
  await turn()
  assert.deepEqual(log, ['1', '2', '3', '4', '5', 'idle'])
})

test('lets the code that was waiting for an answer go first', async () => {
  const { queue, log } = createQueue({})
  const answer = Promise.resolve()
  void answer.then(() => undefined).then(() => log.push('answer'))
  queue.yield()
  queue.push(stanza(1))
  queue.push(stanza(2))
  await turn()
  assert.deepEqual(log, ['answer', '1', '2', 'idle'])
})

test('asks for a pause when too much is waiting', async () => {
  const { queue, gates, log } = createQueue({ 0: ['a'] })
  for (let id = 0; id < 512; id++) queue.push(stanza(id))
  assert.deepEqual(log, ['pause'])
  gates[0].resolve()
  await turn()
  assert.deepEqual(log.slice(-2), ['resume', 'idle'])
  assert.equal(log.length, 512 + 3)
})

test('a cleared queue ignores what it was waiting for', async () => {
  const { queue, gates, log } = createQueue({ 1: ['a'] })
  queue.push(stanza(1))
  queue.clear()
  queue.push(stanza(2))
  gates[0].resolve()
  await turn()
  assert.deepEqual(log, ['2'])
})

test('reports that the records could not be loaded', async () => {
  const { queue, gates, log } = createQueue({ 1: ['a'] })
  queue.push(stanza(1))
  gates[0].reject(new Error('disk on fire'))
  await turn()
  assert.deepEqual(log, ['disk on fire'])
})
