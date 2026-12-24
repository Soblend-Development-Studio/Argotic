import { createCipheriv, createDecipheriv, createHash, createHmac, type Hmac } from 'node:crypto'
import { equalBytes, hkdfSha256 } from '../crypto/primitives.ts'
import { MediaError } from '../errors.ts'
import type { RemoteFile } from './file.ts'

const CIPHER = 'aes-256-cbc'
const IV_SIZE = 16
const KEY_SIZE = 32
const SIDECAR_WINDOW = 65_536
const EMPTY = Buffer.alloc(0)

export const MEDIA_KEY_SIZE = 32
export const MEDIA_MAC_SIZE = 10

const KEY_INFO: Record<RemoteFile['kind'], string> = {
  'app-state': 'WhatsApp App State Keys',
  audio: 'WhatsApp Audio Keys',
  document: 'WhatsApp Document Keys',
  history: 'WhatsApp History Keys',
  image: 'WhatsApp Image Keys',
  sticker: 'WhatsApp Image Keys',
  video: 'WhatsApp Video Keys'
}

export interface FileKeys {
  iv: Buffer
  cipherKey: Buffer
  macKey: Buffer
}

export function deriveFileKeys(kind: RemoteFile['kind'], key: Uint8Array): FileKeys {
  const expanded = hkdfSha256(key, IV_SIZE + 2 * KEY_SIZE, KEY_INFO[kind])
  return {
    iv: expanded.subarray(0, IV_SIZE),
    cipherKey: expanded.subarray(IV_SIZE, IV_SIZE + KEY_SIZE),
    macKey: expanded.subarray(IV_SIZE + KEY_SIZE)
  }
}

/** The same keys and contents always give the same result, so it can be done again to resend. */
export async function* encryptFile(
  pieces: AsyncIterable<Uint8Array>,
  { iv, cipherKey, macKey }: FileKeys
): AsyncGenerator<Buffer> {
  const cipher = createCipheriv(CIPHER, cipherKey, iv)
  const mac = createHmac('sha256', macKey).update(iv)
  for await (const piece of pieces) {
    const ciphertext = cipher.update(piece)
    mac.update(ciphertext)
    yield ciphertext
  }
  const last = cipher.final()
  yield Buffer.concat([last, truncatedDigest(mac.update(last))])
}

/** What it gives is not authentic until it finishes without failing. */
export async function* decryptFile(
  pieces: AsyncIterable<Buffer>,
  { iv, cipherKey, macKey }: FileKeys
): AsyncGenerator<Buffer> {
  const decipher = createDecipheriv(CIPHER, cipherKey, iv)
  const mac = createHmac('sha256', macKey).update(iv)
  let tail: Buffer = EMPTY
  for await (const piece of pieces) {
    // The file ends with its MAC, but nothing says where the end is until it arrives.
    const data = tail.length > 0 ? Buffer.concat([tail, piece]) : piece
    const end = Math.max(0, data.length - MEDIA_MAC_SIZE)
    const ciphertext = data.subarray(0, end)
    tail = data.subarray(end)
    mac.update(ciphertext)
    yield decipher.update(ciphertext)
  }
  if (!equalBytes(truncatedDigest(mac), tail)) throw corrupt()
  let last: Buffer
  try {
    last = decipher.final()
  } catch (cause) {
    throw corrupt(cause)
  }
  yield last
}

/**
 * Lets through only what the sender said that the file was. The hash of the encrypted file is not
 * compared, because the MAC and this one already cover every byte of it.
 */
export async function* verifyFile(
  pieces: AsyncIterable<Buffer>,
  { size, sha256 }: RemoteFile
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256')
  let received = 0
  for await (const piece of pieces) {
    received += piece.length
    if (received > size) {
      throw new MediaError(
        'corrupt',
        `The file has more than the ${size} bytes it was said to have`
      )
    }
    hash.update(piece)
    if (piece.length > 0) yield piece
  }
  if (sha256.length > 0 && !equalBytes(hash.digest(), sha256)) throw corrupt()
}

function corrupt(cause?: unknown): MediaError {
  return new MediaError('corrupt', 'The file is not the one that was sent', { cause })
}

function truncatedDigest(mac: Hmac): Buffer {
  return mac.digest().subarray(0, MEDIA_MAC_SIZE)
}

/**
 * Codes of each part of a file with sound, to play it before it is complete. A part is 64 KB of
 * what is authenticated, and also covers the first block of the next one.
 */
export class Sidecar {
  private readonly macKey: Buffer
  private readonly codes: Buffer[] = []
  private current: Hmac
  /** Only while the block that belongs to two parts goes by. */
  private next: Hmac | undefined
  private position = 0

  constructor({ iv, macKey }: FileKeys) {
    this.macKey = macKey
    this.current = this.startPart()
    this.update(iv)
  }

  update(data: Uint8Array): void {
    let offset = 0
    while (offset < data.length) {
      const limit = this.next ? SIDECAR_WINDOW + IV_SIZE : SIDECAR_WINDOW
      const piece = data.subarray(offset, offset + limit - this.position)
      this.current.update(piece)
      this.next?.update(piece)
      offset += piece.length
      this.position += piece.length
      if (this.position < limit) continue
      if (this.next) {
        this.codes.push(truncatedDigest(this.current))
        this.current = this.next
        this.next = undefined
        this.position = IV_SIZE
      } else {
        this.next = this.startPart()
      }
    }
  }

  finish(): Buffer {
    if (this.position > IV_SIZE) this.codes.push(truncatedDigest(this.current))
    return Buffer.concat(this.codes)
  }

  private startPart(): Hmac {
    return createHmac('sha256', this.macKey)
  }
}
