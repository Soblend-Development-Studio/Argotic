import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ArgoticError } from '../../src/errors.ts'
import { Journal } from '../../src/store/journal.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { Records } from '../../src/store/records.ts'
import type { Collection, Store, StoreWrite } from '../../src/store/store.ts'

const fail = { onError: (error: ArgoticError) => assert.fail(error) }
const text = {
  restore: (bytes: Buffer) => bytes.toString(),
  serialize: (value: string) => Buffer.from(value)
}

/** A memory store that answers when the test says so. */
class SlowStore implements Store {
  readonly memory = memoryStore()
  readonly commits: string[][] = []
  readonly waiting: PromiseWithResolvers<void>[] = []
  rejectNext = false

  async get(
    session: string,
    collection: Collection,
    ids: string[]
  ): Promise<(Buffer | undefined)[]> {
    await Promise.resolve()
    return this.memory.get(session, collection, ids)
  }

  async commit(session: string, writes: readonly StoreWrite[]): Promise<void> {
    this.commits.push(writes.map(({ id }) => id))
    const gate = Promise.withResolvers<void>()
    this.waiting.push(gate)
    await gate.promise
    if (this.rejectNext) {
      this.rejectNext = false
      throw new Error('disk full')
    }
    await this.memory.commit(session, writes)
  }

  list = (session: string, collection: Collection) => this.memory.list(session, collection)
  clear = (session: string) => this.memory.clear(session)
  sessions = () => this.memory.sessions()
  close = () => undefined

  async release(): Promise<void> {
    this.waiting.shift()!.resolve()
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('with a synchronous store, actions run before flush returns', () => {
  const store = memoryStore()
  const journal = new Journal(store, 's', fail)
  let done = false
  journal.put('prekey', '1', Buffer.from('a'))
  journal.afterCommit(() => (done = true))
  assert.equal(done, false)
  journal.flush()
  assert.equal(done, true)
  assert.deepEqual(store.get('s', 'prekey', ['1']), [Buffer.from('a')])
})

test('groups what is written during a commit and keeps the order of the actions', async () => {
  const store = new SlowStore()
  const journal = new Journal(store, 's', fail)
  const log: string[] = []
  journal.put('prekey', '1', Buffer.from('a'))
  journal.afterCommit(() => log.push('first'))
  journal.flush()
  for (const id of ['2', '3', '2']) {
    journal.put('prekey', id, Buffer.from(id))
    journal.afterCommit(() => log.push(id))
    journal.flush()
  }
  assert.deepEqual(store.commits, [['1']])
  assert.deepEqual(log, [])
  await store.release()
  assert.deepEqual(log, ['first'])
  assert.deepEqual(store.commits, [['1'], ['2', '3']])
  await store.release()
  assert.deepEqual(log, ['first', '2', '3', '2'])
})

test('a failed commit is reported and repeated with the newest values', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new SlowStore()
  const errors: ArgoticError[] = []
  const journal = new Journal(store, 's', { onError: error => errors.push(error) })
  let stored = 0
  journal.put('prekey', '1', Buffer.from('old'))
  journal.put('prekey', '2', Buffer.from('kept'))
  journal.afterCommit(() => stored++)
  store.rejectNext = true
  journal.flush()
  journal.put('prekey', '1', Buffer.from('new'))
  await store.release()
  assert.equal(errors[0].code, 'STORE_FAILED')
  assert.equal((errors[0].cause as Error).message, 'disk full')
  assert.equal(stored, 0)
  assert.equal(journal.pending('prekey', '2')?.value?.toString(), 'kept')

  context.mock.timers.tick(500)
  assert.equal(store.commits.length, 2)
  await store.release()
  assert.equal(stored, 1)
  assert.deepEqual(store.memory.get('s', 'prekey', ['1', '2']), [
    Buffer.from('new'),
    Buffer.from('kept')
  ])
})

test('once closed, it leaves the store alone until it is opened again', async () => {
  const store = new SlowStore()
  const journal = new Journal(store, 's', fail)
  journal.put('prekey', '1', Buffer.from('a'))
  const closed = journal.close()
  journal.put('prekey', '2', Buffer.from('b'))
  journal.flush()
  await store.release()
  await closed
  assert.deepEqual(store.commits, [['1']])
  assert.equal(journal.pending('prekey', '2')?.value?.toString(), 'b')
  journal.open()
  assert.deepEqual(store.commits, [['1'], ['2']])
})

test('records come from memory, then from the journal, then from the store', async () => {
  const store = new SlowStore()
  await store.memory.commit('s', [{ collection: 'lid', id: 'a', value: Buffer.from('stored') }])
  const journal = new Journal(store, 's', fail)
  const records = new Records({ store, session: 's', journal }, 'lid', 2, text)

  const wait = records.load(['a', 'missing'])
  assert.ok(wait instanceof Promise)
  assert.ok(records.load(['a']) instanceof Promise, 'a second reader waits for the same load')
  await wait
  assert.equal(records.get('a'), 'stored')
  assert.equal(records.get('missing'), undefined)
  assert.equal(records.load(['a', 'missing']), undefined)

  records.set('a', 'changed')
  for (const id of ['b', 'c', 'd', 'e']) records.set(id, 'other')
  assert.equal(records.size, 4, 'the capacity is at least twice what was asked for at once')
  assert.equal(records.get('a'), undefined, 'evicted while its write was pending')
  assert.equal(records.load(['a']), undefined)
  assert.equal(records.get('a'), 'changed')
})

test('a synchronous store never makes the caller wait', () => {
  const store = memoryStore()
  void store.commit('s', [{ collection: 'lid', id: 'a', value: Buffer.from('x') }])
  const records = new Records(
    { store, session: 's', journal: new Journal(store, 's', fail) },
    'lid',
    10,
    text
  )
  assert.equal(records.load(['a', 'b']), undefined)
  assert.equal(records.get('a'), 'x')
})

test('a value written while the store answers is not overwritten', async () => {
  const store = new SlowStore()
  await store.memory.commit('s', [{ collection: 'lid', id: 'a', value: Buffer.from('old') }])
  const journal = new Journal(store, 's', fail)
  const records = new Records({ store, session: 's', journal }, 'lid', 10, text)
  const wait = records.load(['a'])
  records.set('a', 'new')
  await wait
  assert.equal(records.get('a'), 'new')
})
