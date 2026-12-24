import assert from 'node:assert/strict'
import { randomBytes, randomInt } from 'node:crypto'
import { test } from 'node:test'
import { FRAME_HEADER_SIZE, FrameReader, writeFrameLength } from '../../src/transport/frames.ts'

function frame(payload: Buffer): Buffer {
  const output = Buffer.alloc(FRAME_HEADER_SIZE + payload.length)
  writeFrameLength(output, 0, payload.length)
  output.set(payload, FRAME_HEADER_SIZE)
  return output
}

test('reassembles frames no matter how the stream is cut', () => {
  for (let round = 0; round < 300; round++) {
    const payloads = Array.from({ length: 6 }, () => randomBytes(randomInt(0, 400)))
    const stream = Buffer.concat(payloads.map(frame))
    const received: Buffer[] = []
    const reader = new FrameReader(payload => received.push(Buffer.from(payload)))
    for (let offset = 0; offset < stream.length;) {
      const size = randomInt(1, round % 2 === 0 ? 5 : 500)
      reader.push(stream.subarray(offset, offset + size))
      offset += size
    }
    assert.deepEqual(received, payloads)
  }
})

test('writes the length in three big-endian bytes', () => {
  const target = Buffer.alloc(5)
  writeFrameLength(target, 1, 0x012345)
  assert.equal(target.toString('hex'), '0001234500')
})

test('rejects a frame that does not fit in three bytes', () => {
  assert.throws(() => writeFrameLength(Buffer.alloc(3), 0, 2 ** 24), { code: 'INVALID_ARGUMENT' })
})
