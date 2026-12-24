import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  AdvKeyIndexList,
  ClientPayload,
  HistorySync,
  Message,
  decode,
  decodeParts,
  encode,
  messageType,
  splitStream,
  type proto
} from '../../src/proto/index.ts'

const bytes = (hex: string) => Buffer.from(hex.replaceAll(' ', ''), 'hex')

describe('protobuf codec', () => {
  test('matches the examples of the protobuf encoding guide', () => {
    // https://protobuf.dev/programming-guides/encoding: field 1 = 150, field 2 = "testing"
    const DeviceIdentity = messageType<proto.ADVDeviceIdentity>('ADVDeviceIdentity')
    assert.deepEqual(encode(DeviceIdentity, { rawId: 150 }), bytes('08 96 01'))
    assert.deepEqual(decode(DeviceIdentity, bytes('08 96 01')), { rawId: 150 })
    const Forwarded = messageType<proto.Message.ProtocolMessage>('Message.ProtocolMessage')
    assert.deepEqual(encode(Forwarded, { type: 3 }), bytes('10 03'))
  })

  test('writes fields in ascending order whatever the key order', () => {
    const encoded = encode(Message, {
      messageContextInfo: { deviceListMetadataVersion: 2 },
      conversation: 'testing'
    })
    assert.deepEqual(encoded, bytes('0a 07 74657374696e67 9a02 02 10 02'))
  })

  test('sizes nested messages longer than one length byte', () => {
    for (const length of [0, 100, 126, 127, 128, 16_383, 16_384, 70_000]) {
      const message: proto.Message = { extendedTextMessage: { text: 'a'.repeat(length) } }
      assert.deepEqual(decode(Message, encode(Message, message)), message)
    }
  })

  test('keeps 64-bit integers exact', () => {
    const values = [0, 1, 0xffff_ffff, 2 ** 53 - 1, 2n ** 53n, 2n ** 64n - 1n]
    for (const username of values) {
      assert.deepEqual(decode(ClientPayload, encode(ClientPayload, { username })), { username })
    }
    const Setting = messageType<proto.ACP2Setting>('ACP2Setting')
    for (const settingTimestamp of [-1, -(2 ** 53) + 1, -(2n ** 63n), 2n ** 63n - 1n]) {
      assert.deepEqual(decode(Setting, encode(Setting, { settingTimestamp })), { settingTimestamp })
    }
  })

  test('sign-extends negative int32 values', () => {
    const encoded = encode(ClientPayload, { connectType: -1 })
    assert.deepEqual(encoded, bytes('60 ffffffffffffffffff01'))
    assert.deepEqual(decode(ClientPayload, encoded), { connectType: -1 })
  })

  test('reads repeated scalars packed and unpacked', () => {
    assert.deepEqual(encode(AdvKeyIndexList, { validIndexes: [1, 300] }), bytes('22 03 01 ac02'))
    assert.deepEqual(decode(AdvKeyIndexList, bytes('22 03 01 ac02')), { validIndexes: [1, 300] })
    assert.deepEqual(decode(AdvKeyIndexList, bytes('20 01 20 ac02')), { validIndexes: [1, 300] })
  })

  test('skips fields it does not know', () => {
    // Field 1999 with each wire type, then field 1 = 5.
    const unknown = 'f87c 01  f97c 0102030405060708  fa7c 02 aabb  fd7c 01020304'
    assert.deepEqual(decode(AdvKeyIndexList, bytes(`${unknown} 08 05`)), { rawId: 5 })
  })

  test('rejects malformed input', () => {
    const inputs = ['08', '0a', '0a 05 61', '0b', '32 05 0a 02 61']
    for (const input of inputs) {
      assert.throws(() => decode(Message, bytes(input)), { code: 'DECODE_FAILED' }, input)
    }
    const overlong = bytes('08 ffffffffffffffffffff01')
    assert.throws(() => decode(AdvKeyIndexList, overlong), { code: 'DECODE_FAILED' })
  })

  test('limits nesting', () => {
    let nested = bytes('')
    const wrap = (inner: Buffer) => {
      const quoted = encode(messageType<proto.Message.FutureProofMessage>('Message.FutureProofMessage'), {})
      assert.equal(quoted.length, 0)
      const length = (size: number) => (size < 128 ? [size] : [(size & 0x7f) | 0x80, size >> 7])
      const body = Buffer.concat([Buffer.from([0x0a, ...length(inner.length)]), inner])
      return Buffer.concat([Buffer.from([0xaa, 0x02, ...length(body.length)]), body])
    }
    for (let depth = 0; depth < 60; depth++) nested = wrap(nested)
    assert.throws(() => decode(Message, nested), { code: 'DECODE_FAILED' })
  })

  test('names the field that does not exist', () => {
    const wrong = { conversacion: 'hola' } as proto.Message
    assert.throws(() => encode(Message, wrong), { code: 'INVALID_ARGUMENT', message: /conversacion/ })
  })
})

describe('messages that arrive in pieces', () => {
  const history = {
    syncType: 3,
    conversations: [1, 20, 5000].map(count => ({ id: 'a@lid', name: 'x'.repeat(count) })),
    progress: 300,
    pushnames: [{ id: 'b@lid' }, {}],
    nctSalt: Buffer.alloc(200, 7)
  }
  const whole = encode(HistorySync, history)

  async function* cut(bytes: Buffer, size: number): AsyncGenerator<Buffer> {
    for (let start = 0; start < bytes.length; start += size) {
      yield await Promise.resolve(bytes.subarray(start, start + size))
    }
  }

  test('have the same fields whatever the size of the pieces', async () => {
    const expected = [...decodeParts(HistorySync, whole)]
    assert.equal(expected.length, 8)
    for (const size of [1, 2, 3, 14, 15, 16, 17, 100, 1000, whole.length]) {
      const parts: proto.HistorySync[] = []
      for await (const field of splitStream(cut(whole, size))) {
        parts.push(decode(HistorySync, field.whole))
      }
      assert.deepEqual(parts, expected)
    }
  })

  test('fail if the end is missing', async () => {
    const truncated = async () => {
      const pieces = cut(whole.subarray(0, -3), 1000)
      for await (const field of splitStream(pieces)) decode(HistorySync, field.whole)
    }
    await assert.rejects(truncated, { code: 'DECODE_FAILED' })
  })
})
