import { createHash } from 'node:crypto'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import { MEDIA_KEY_SIZE, Sidecar, deriveFileKeys, encryptFile } from './cipher.ts'
import type { MediaDetails, MediaKind } from './file.ts'
import { watch } from './pieces.ts'
import { Probe } from './probe/probe.ts'
import type { Source } from './source.ts'
import { Spool } from './spool.ts'

const EMPTY = Buffer.alloc(0)

/** What can be played before it is complete. */
const PLAYABLE: ReadonlySet<MediaKind> = new Set(['audio', 'video'])

/** A file ready to be uploaded, as many times as it takes. */
export interface Parcel {
  size: number
  /** Bytes to upload. Encrypting makes a file a little longer. */
  uploadSize: number
  /** Empty if the file is not encrypted, like its encrypted hash. */
  key: Buffer
  sha256: Buffer
  encryptedSha256: Buffer
  sidecar: Buffer | undefined
  mimeType: string | undefined
  details: MediaDetails
  contents(): AsyncIterable<Uint8Array>
  dispose(): Promise<void>
}

/**
 * The address to upload a file to has its hash, so everything has to be encrypted before sending
 * the first byte. What can be read again is encrypted again while it is sent, which costs less than
 * keeping it. The rest is kept encrypted.
 */
export async function pack(
  source: Source,
  kind: MediaKind,
  { encrypted, signal }: { encrypted: boolean; signal: AbortSignal }
): Promise<Parcel> {
  const key = encrypted ? randomBytes(MEDIA_KEY_SIZE) : EMPTY
  const keys = encrypted ? deriveFileKeys(kind, key) : undefined
  const sidecar = keys && PLAYABLE.has(kind) ? new Sidecar(keys) : undefined
  const spool = source.repeatable ? undefined : new Spool()
  const probe = new Probe()
  const original = new Measure()
  const ciphertext = keys && new Measure()
  const pieces = watch(source.read(), piece => {
    signal.throwIfAborted()
    original.add(piece)
    probe.push(piece)
  })
  try {
    for await (const piece of keys ? encryptFile(pieces, keys) : pieces) {
      ciphertext?.add(piece)
      sidecar?.update(piece)
      await spool?.write(piece)
    }
    if (original.size === 0) throw new ArgoticError('INVALID_ARGUMENT', 'The file is empty')
  } catch (error) {
    await spool?.dispose()
    throw error
  }
  probe.finish()
  const encryptAgain = () => (keys ? encryptFile(source.read(), keys) : source.read())
  return {
    size: original.size,
    uploadSize: (ciphertext ?? original).size,
    key,
    sha256: original.hash(),
    encryptedSha256: ciphertext?.hash() ?? EMPTY,
    sidecar: sidecar?.finish(),
    mimeType: probe.mimeType,
    details: probe.details,
    contents: () => spool?.read() ?? encryptAgain(),
    dispose: async () => spool?.dispose()
  }
}

class Measure {
  size = 0
  private readonly digest = createHash('sha256')

  add(piece: Uint8Array): void {
    this.size += piece.length
    this.digest.update(piece)
  }

  hash(): Buffer {
    return this.digest.digest()
  }
}
