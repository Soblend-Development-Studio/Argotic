import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hkdfSha256 } from '../../src/crypto/primitives.ts'
import {
  MAX_SKIPPED_KEYS,
  NO_SKIPPED_KEYS,
  messageSeed,
  nextChainKey,
  seek,
  type Chain
} from '../../src/signal/chain.ts'

const hex = (text: string) => Buffer.from(text, 'hex')

// The vector is the one for version 3 in ChainKeyTest, from libsignal-protocol-java.
test('derives message and chain keys as libsignal does', () => {
  const chainKey = hex('8ab72d6f4cc5ac0d387eaf463378ddb28edd07385b1cb01250c715982e7ad48f')
  const keys = hkdfSha256(messageSeed(chainKey), 80, 'WhisperMessageKeys')
  assert.equal(
    keys.toString('hex', 0, 64),
    'bf51e9d75e0e31031051f82a2491ffc084fa298b7793bd9db620056febf45217' +
      'c6c77d6a73a354337a56435e34607dfe48e3ace14e77314dc6abc172e7a7030b'
  )
  assert.equal(
    nextChainKey(chainKey).toString('hex'),
    '28e8f8fee54b801eef7c5cfb2f17f32c7b334485bbb70fac6ec10342a246d15d'
  )
})

const start: Chain = { key: Buffer.alloc(32, 7), counter: 0, skipped: NO_SKIPPED_KEYS }

function advance(chain: Chain, counter: number): { seed: Buffer; next: Chain } {
  const found = seek(chain, counter)
  assert.ok(typeof found !== 'string', `message ${counter} should be readable`)
  return found
}

test('hands out each key once, in any order', () => {
  const inOrder: Buffer[] = []
  let chain = start
  for (let counter = 0; counter < 6; counter++) {
    const { seed, next } = advance(chain, counter)
    inOrder.push(seed)
    chain = next
  }
  chain = start
  for (const counter of [3, 0, 5, 2, 1, 4]) {
    const { seed, next } = advance(chain, counter)
    assert.deepEqual(seed, inOrder[counter])
    assert.equal(seek(next, counter), 'duplicate')
    chain = next
  }
  assert.equal(chain.skipped.length, 0)
})

test('limits how far it jumps and how many keys it keeps', () => {
  assert.equal(seek(start, MAX_SKIPPED_KEYS + 1), 'too-far-ahead')
  const { next } = advance(start, MAX_SKIPPED_KEYS)
  const later = advance(next, next.counter + 10).next
  assert.equal(later.skipped.length, next.skipped.length)
  assert.equal(seek(later, 0), 'duplicate')
  assert.ok(typeof seek(later, 10) !== 'string')
})
