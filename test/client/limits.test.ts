import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoundedMap } from '../../src/bounded-map.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { Records } from '../../src/store/records.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'

const CROWD = 40

test('a bounded map forgets its oldest entries', () => {
  const map = new BoundedMap<number>(2)
  map.set('a', 1).set('b', 2).set('a', 3).set('c', 4)
  assert.deepEqual(Object.fromEntries(map), { b: 2, c: 4 })
})

test('what a session keeps in memory does not grow with the people it talks to', async context => {
  const server = await startServer(context)
  const store = memoryStore()
  const bot = await startBot(context, server, server.phone('5215550001'), { store })
  // The store does grow, and the rest is what the test keeps.
  const { errors, events, log, past, phone, states } = bot
  const outside = new Set<unknown>([store, errors, events, log, past, phone, states])

  const [friend] = await meetPeople(bot, server)
  // The last 256 messages are kept, in case somebody asks for them again.
  for (let index = 0; index < 300; index++) await bot.messenger.send(friend.jid, 'hola')
  const before = measureCollections(bot, outside)
  await meetPeople(bot, server)
  const after = measureCollections(bot, outside)

  const grown = [...after].filter(([path, size]) => size > (before.get(path) ?? size))
  assert.deepEqual(grown, [])
  assert.deepEqual(errors, [])
})

/** Many people write for the first time, in private and in a group, and all of them get an answer. */
async function meetPeople(bot: Bot, server: MockServer): Promise<MockPhone[]> {
  const { messenger, phone } = bot
  const known = bot.events.message?.length ?? 0
  const people = Array.from({ length: CROWD }, (_, index) =>
    server.phone(String(5_215_560_000 + known + index))
  )
  for (const person of people) {
    await person.send(phone, 'hola')
    await messenger.send(person.jid, 'hola', { idempotencyKey: person.number })
    const group = server.group(person.number, [phone, person])
    await person.send(group, 'hola')
    await messenger.send(group.jid, 'hola')
  }
  await until(() => bot.events.message?.length === known + 2 * CROWD)
  return people
}

/**
 * The size of every collection that can be reached from an object, by the path that leads to it.
 * It leaves out the two classes that have a limit of their own.
 */
function measureCollections(root: object, outside: ReadonlySet<unknown>): Map<string, number> {
  const sizes = new Map<string, number>()
  const seen = new Set(outside)
  const found: [path: string, value: unknown][] = [['', root]]
  for (const [path, value] of found) {
    if (typeof value !== 'object' || value === null || seen.has(value)) continue
    if (value instanceof BoundedMap || value instanceof Records || isOfNode(value)) continue
    seen.add(value)
    const isCollection = value instanceof Map || value instanceof Set
    if (isCollection) sizes.set(path, value.size)
    else if (Array.isArray(value)) sizes.set(path, value.length)
    const entries: Iterable<[unknown, unknown]> = isCollection
      ? value.entries()
      : Object.entries(value)
    for (const [key, inner] of entries) found.push([`${path}/${String(key)}`, inner])
  }
  return sizes
}

/** Buffers, and what keeps a process alive: sockets and timers. */
function isOfNode(value: object): boolean {
  return ArrayBuffer.isView(value) || 'unref' in value
}
