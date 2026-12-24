import { hkdfSha256, hmacSha256 } from '../crypto/primitives.ts'

const MESSAGE_KEY_INPUT = Buffer.from([1])
const CHAIN_KEY_INPUT = Buffer.from([2])
const SEED_SIZE = 32
const COUNTER_SIZE = 4
const ENTRY_SIZE = COUNTER_SIZE + SEED_SIZE

/** Keys kept for messages that have not arrived, and how far ahead a message may be. */
export const MAX_SKIPPED_KEYS = 2000

/**
 * A chain of message keys. `skipped` packs the counter and the seed of every message that was
 * jumped over, in order, so an idle chain is three small values.
 */
export interface Chain {
  readonly key: Buffer
  readonly counter: number
  readonly skipped: Buffer
}

export interface RatchetKeys {
  rootKey: Buffer
  chainKey: Buffer
}

export const NO_SKIPPED_KEYS = Buffer.alloc(0)

export function messageSeed(chainKey: Uint8Array): Buffer {
  return hmacSha256(chainKey, MESSAGE_KEY_INPUT)
}

export function nextChainKey(chainKey: Uint8Array): Buffer {
  return hmacSha256(chainKey, CHAIN_KEY_INPUT)
}

export function ratchetKeys(rootKey: Uint8Array, sharedSecret: Uint8Array): RatchetKeys {
  const output = hkdfSha256(sharedSecret, 64, 'WhisperRatchet', rootKey)
  return { rootKey: output.subarray(0, 32), chainKey: output.subarray(32) }
}

/**
 * Finds the seed of a message. The chain is not modified: `next` is what must replace it once the
 * message proves to be authentic.
 */
export function seek(
  chain: Chain,
  counter: number
): { seed: Buffer; next: Chain } | 'duplicate' | 'too-far-ahead' {
  if (counter < chain.counter) return takeSkipped(chain, counter)
  const jump = counter - chain.counter
  if (jump > MAX_SKIPPED_KEYS) return 'too-far-ahead'
  let { key, skipped } = chain
  if (jump > 0) {
    const passed = Buffer.allocUnsafe(jump * ENTRY_SIZE)
    for (let index = 0; index < jump; index++) {
      const start = passed.writeUInt32BE(chain.counter + index, index * ENTRY_SIZE)
      passed.set(messageSeed(key), start)
      key = nextChainKey(key)
    }
    skipped = Buffer.concat([skipped, passed]).subarray(-MAX_SKIPPED_KEYS * ENTRY_SIZE)
  }
  return {
    seed: messageSeed(key),
    next: { key: nextChainKey(key), counter: counter + 1, skipped }
  }
}

function takeSkipped(
  { key, counter: position, skipped }: Chain,
  counter: number
): { seed: Buffer; next: Chain } | 'duplicate' {
  for (let start = 0; start < skipped.length; start += ENTRY_SIZE) {
    if (skipped.readUInt32BE(start) !== counter) continue
    const end = start + ENTRY_SIZE
    const rest = Buffer.concat([skipped.subarray(0, start), skipped.subarray(end)])
    return {
      seed: skipped.subarray(start + COUNTER_SIZE, end),
      next: { key, counter: position, skipped: rest }
    }
  }
  return 'duplicate'
}
