import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { decodeNode } from '../../src/binary/decoder.ts'
import { encodeNode } from '../../src/binary/encoder.ts'
import { node, type BinaryNode } from '../../src/binary/node.ts'
import { DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS } from '../../src/binary/tokens.ts'

/** Hexadecimal produced by the encoder of Baileys 7.3.0 for the same nodes. */
const VECTORS: Record<string, { value: BinaryNode; hex: string }> = {
  'hexadecimal id and phone JID': {
    value: node('ack', {
      id: '3EB0C431C26A1916E2F1',
      to: '5215512345678@s.whatsapp.net',
      class: 'receipt'
    }),
    hex: '00f8071b08fb0a3eb0c431c26a1916e2f111faff875215512345678f031507'
  },
  'server JID, dashes and dots, nested child': {
    value: node('iq', { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p', id: '12.34-5' }, [
      node('ping')
    ]),
    hex: '00f80a1911fa00030429165708ff8412b34a5ff801f80156'
  },
  'LID with device, UTF-8 name, binary content': {
    value: node(
      'message',
      {
        from: '123456789012345:7@lid',
        type: 'text',
        id: 'ABCDEF',
        notify: 'Ñandú 🙂',
        t: '1766450000'
      },
      [node('enc', { v: '2', type: 'msg' }, Buffer.from('0102030405', 'hex'))]
    ),
    hex:
      '00f80c1306f70107ff88123456789012345f043808fb03abcdef18fc0cc391616e64c3ba20f09f99821a' +
      'ff051766450000f801f8061d5145044dfc050102030405'
  },
  'group and participant device': {
    value: node('receipt', {
      to: '120363041234567890@g.us',
      participant: '5215512345678:12@s.whatsapp.net'
    }),
    hex: '00f8050711faff091203630412345678901c05f7000cff875215512345678f'
  }
}

function roundTrip(value: BinaryNode): BinaryNode {
  return decodeNode(Buffer.from(encodeNode(value)))
}

describe('node codec', () => {
  for (const [name, { value, hex }] of Object.entries(VECTORS)) {
    test(`encodes and decodes: ${name}`, () => {
      assert.equal(encodeNode(value).toString('hex'), hex)
      assert.deepEqual(decodeNode(Buffer.from(hex, 'hex')), value)
    })
  }

  test('covers every dictionary token', () => {
    for (const token of [...SINGLE_BYTE_TOKENS, ...DOUBLE_BYTE_TOKENS.flat()]) {
      const encoded = encodeNode(node('iq', { id: token }))
      assert.ok(encoded.length <= 7, `${token} should be a token`)
      assert.equal(roundTrip(node('iq', { id: token })).attrs.id, token)
    }
  })

  test('chooses the length prefix by size', () => {
    for (const size of [0, 1, 255, 256, 65_535, 0x0f_ffff, 0x10_0000]) {
      const content = Buffer.alloc(size, 7)
      assert.deepEqual(roundTrip(node('enc', {}, content)).content, content)
    }
    for (const size of [1, 127, 128, 255, 256, 5000]) {
      const notify = 'ñ'.repeat(size)
      assert.equal(roundTrip(node('message', { notify })).attrs.notify, notify)
    }
  })

  test('uses two-byte list sizes from 256 children on', () => {
    const children = Array.from({ length: 300 }, (_, index) => node('user', { id: String(index) }))
    assert.deepEqual(roundTrip(node('list', {}, children)).content, children)
  })

  test('leaves out undefined attributes', () => {
    assert.deepEqual(roundTrip(node('ack', { id: '1', participant: undefined })).attrs, { id: '1' })
  })

  test('keeps text that only looks like a JID', () => {
    const email = 'ventas@example.com'
    assert.equal(roundTrip(node('email', { jid: email })).attrs.jid, email)
  })

  test('encodes hosted, messenger and interop JIDs', () => {
    const jids = [
      '5215512345678:99@hosted',
      '123456789012345:99@hosted.lid',
      '100012345678901:3@msgr',
      '7-998877:2@interop'
    ]
    for (const jid of jids) assert.equal(roundTrip(node('ack', { to: jid })).attrs.to, jid)
  })

  test('reads compressed frames', () => {
    const plain = Buffer.from(encodeNode(node('ib', {}, [node('offline', { count: '3' })])))
    const compressed = Buffer.concat([Buffer.from([2]), deflateSync(plain.subarray(1))])
    assert.deepEqual(decodeNode(compressed), decodeNode(plain))
  })

  test('returns binary content without copying it', () => {
    const frame = Buffer.from(encodeNode(node('enc', {}, Buffer.alloc(32))))
    assert.equal((decodeNode(frame).content as Buffer).buffer, frame.buffer)
  })

  test('rejects malformed frames', () => {
    const frames = [
      '',
      '00',
      '0000',
      '00f800',
      '00f80100',
      '00f805071',
      '00f80219f4',
      '00f80319fc05aa'
    ]
    for (const hex of frames) {
      assert.throws(() => decodeNode(Buffer.from(hex, 'hex')), { code: 'DECODE_FAILED' }, hex)
    }
  })

  test('never reads past a truncated frame', () => {
    const frame = Buffer.from(VECTORS['LID with device, UTF-8 name, binary content'].hex, 'hex')
    for (let length = 0; length < frame.length; length++) {
      assert.throws(() => decodeNode(Buffer.from(frame.subarray(0, length))), {
        code: 'DECODE_FAILED'
      })
    }
  })
})
