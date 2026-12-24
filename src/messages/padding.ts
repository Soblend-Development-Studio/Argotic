import { randomBytes } from '../crypto/primitives.ts'

const MAX_PADDING = 15

/** Hides the exact length of a message with up to 15 bytes, all of them equal to how many there are. */
export function pad(message: Uint8Array): Buffer {
  const length = randomBytes(1)[0] % (MAX_PADDING + 1) || MAX_PADDING
  const padded = Buffer.allocUnsafe(message.length + length)
  padded.set(message)
  padded.fill(length, message.length)
  return padded
}

/** Returns undefined if the padding is not valid. */
export function unpad(padded: Buffer): Buffer | undefined {
  const length = padded[padded.length - 1]
  if (length === undefined || length === 0 || length > padded.length) return undefined
  const end = padded.length - length
  for (let index = end; index < padded.length; index++) {
    if (padded[index] !== length) return undefined
  }
  return padded.subarray(0, end)
}
