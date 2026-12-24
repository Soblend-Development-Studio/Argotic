import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { TurnWriter } from '../../src/transport/turn-writer.ts'

function record(): { stream: Writable; calls: Buffer[][] } {
  const calls: Buffer[][] = []
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      calls.push([chunk])
      done()
    },
    writev(chunks, done) {
      calls.push(chunks.map(({ chunk }) => chunk as Buffer))
      done()
    }
  })
  return { stream, calls }
}

test('what a turn writes leaves together, with what its promises write', async () => {
  const { stream, calls } = record()
  const writer = new TurnWriter(stream)
  const answer = async () => {
    for (let hop = 0; hop < 20; hop++) await Promise.resolve()
    writer.write(Buffer.from('answer'))
  }
  writer.write(Buffer.from('receipt'))
  void answer()
  await nextTurn()
  assert.deepEqual(calls.map(String), ['receipt,answer'])

  writer.write(Buffer.from('later'))
  assert.equal(calls.length, 1)
  await nextTurn()
  assert.deepEqual(calls.map(String), ['receipt,answer', 'later'])
})

test('does not hold back more than what fills a few packets', async () => {
  const { stream, calls } = record()
  const writer = new TurnWriter(stream)
  const chunk = Buffer.alloc(30_000)
  for (let index = 0; index < 4; index++) writer.write(chunk)
  assert.deepEqual(
    calls.map(({ length }) => length),
    [3]
  )
  await nextTurn()
  assert.deepEqual(
    calls.map(({ length }) => length),
    [3, 1]
  )
})

test('ending the stream sends what was waiting', async () => {
  const { stream, calls } = record()
  new TurnWriter(stream).write(Buffer.from('goodbye'))
  stream.end()
  assert.deepEqual(calls.map(String), ['goodbye'])
  await nextTurn()
  assert.equal(calls.length, 1)
})
