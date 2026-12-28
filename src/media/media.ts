import { setMaxListeners } from 'node:events'
import type { Readable } from 'node:stream'
import { ArgoticError } from '../errors.ts'
import { Limiter } from '../limiter.ts'
import type { Ask } from '../session/usync.ts'
import type { DialOptions } from '../transport/dial.ts'
import { decryptFile, deriveFileKeys, verifyFile } from './cipher.ts'
import {
  isEncrypted,
  reviveFile,
  type MediaKind,
  type RemoteFile,
  type UploadedFile
} from './file.ts'
import { HttpClient } from '../transport/http.ts'
import { mimeTypeOf } from './mime.ts'
import { pack, type Parcel } from './parcel.ts'
import { collect, peek, save, toStream, type Glimpse } from './pieces.ts'
import { MediaServers } from './servers.ts'
import { isMediaFile, openSource, type MediaSource, type Source } from './source.ts'

const MAX_UPLOADS_AT_ONCE = 4

const DEFAULT_MIME_TYPE: Record<MediaKind, string> = {
  audio: 'audio/mpeg',
  document: 'application/octet-stream',
  image: 'image/jpeg',
  sticker: 'image/webp',
  video: 'video/mp4'
}

export interface MediaOptions extends DialOptions {
  /** Whether files travel over TLS. Only simulated servers do without it. */
  isSecure: boolean
}

export interface TransferOptions {
  /** Interrupts the transfer. */
  signal?: AbortSignal
}

export interface UploadOptions extends TransferOptions {
  /** Name that a document is shown with. By default, the one of its path or its address. */
  fileName?: string
  mimeType?: string
  /** Channels are public, so their files are not encrypted and cannot be used in other chats. */
  forChannel?: boolean
}

/** The files of the messages: what is sent and what is received. */
export class Media {
  private readonly http: HttpClient
  private readonly findServers: () => MediaServers
  private readonly uploads = new Limiter(MAX_UPLOADS_AT_ONCE)
  private servers: MediaServers
  private closing = createAborter()

  /** @internal */
  constructor(ask: Ask, { isSecure, ...dialing }: MediaOptions) {
    this.http = new HttpClient(dialing)
    this.findServers = () => new MediaServers(ask, this.http, isSecure)
    this.servers = this.findServers()
  }

  /** @internal Has to be called on each connection, so that the first upload does not wait. */
  prepare(): void {
    this.servers.prepare()
  }

  /**
   * Uploads a file. What this gives can be sent to as many chats as needed without uploading it
   * again, until WhatsApp deletes it some weeks later.
   */
  upload(kind: MediaKind, source: MediaSource, options: UploadOptions = {}): Promise<UploadedFile> {
    const signal = this.signalWith(options)
    return this.uploads.run(async () => {
      const opened = this.open(source, signal)
      const parcel = await pack(opened, kind, { encrypted: !options.forChannel, signal })
      try {
        const name = options.fileName ?? opened.name
        const mimeType = options.mimeType ?? chooseMimeType(kind, parcel, name)
        const { directPath, url, handle } = await this.servers.upload(kind, parcel, signal)
        const { size, key, sha256, encryptedSha256, sidecar, details } = parcel
        const stored = { kind, mimeType, size, directPath, key, sha256, encryptedSha256 }
        return { ...stored, ...details, name, url, handle, sidecar, uploadedAt: new Date() }
      } finally {
        await parcel.dispose()
      }
    })
  }

  /** The file in memory. It never has more bytes than `file.size` says. */
  download(file: RemoteFile, options?: TransferOptions): Promise<Buffer> {
    return collect(this.read(file, options))
  }

  /** Saves the file, which appears in `path` when it is complete. */
  downloadTo(file: RemoteFile, path: string, options?: TransferOptions): Promise<void> {
    return save(this.read(file, options), path)
  }

  /** The file as it arrives. If it is not the one that was sent, the stream fails at the end. */
  stream(file: RemoteFile, options?: TransferOptions): Readable {
    return toStream(this.read(file, options))
  }

  read(stored: RemoteFile, options: TransferOptions = {}): AsyncGenerator<Buffer> {
    const file = reviveFile(stored)
    const pieces = this.servers.download(file, this.signalWith(options))
    if (!isEncrypted(file)) return verifyFile(pieces, file)
    return verifyFile(decryptFile(pieces, deriveFileKeys(file.kind, file.key)), file)
  }

  /** @internal A file that is going to be sent, in memory. */
  load(source: MediaSource): Promise<Buffer> {
    return collect(this.open(source, this.signal).read())
  }

  /** @internal The same, if it is not larger than the limit. */
  async peek(source: MediaSource, limit: number): Promise<Glimpse & Pick<Source, 'name'>> {
    const opened = this.open(source, this.signal)
    return { name: opened.name, ...(await peek(opened.read(), limit)) }
  }

  /** @internal Interrupted when the client is closed. */
  get signal(): AbortSignal {
    return this.closing.signal
  }

  /** Interrupts what is being uploaded and downloaded. */
  close(): void {
    this.closing.abort(new ArgoticError('CONNECTION_CLOSED', 'The client was closed'))
    this.closing = createAborter()
    // What starts later has to ask where they are, and that fails while the client is closed.
    this.servers = this.findServers()
    this.http.close()
  }

  private open(source: MediaSource, signal: AbortSignal): Source {
    if (!isMediaFile(source)) return openSource(source, this.http, signal)
    return { name: undefined, repeatable: false, read: () => this.read(source, { signal }) }
  }

  private signalWith({ signal }: TransferOptions): AbortSignal {
    return signal ? AbortSignal.any([signal, this.signal]) : this.signal
  }
}

/** Every transfer listens to the same signal, and that many listeners would look like a leak. */
function createAborter(): AbortController {
  const aborter = new AbortController()
  setMaxListeners(0, aborter.signal)
  return aborter
}

/** Documents trust the name first, because many formats are the same on the inside. */
function chooseMimeType(kind: MediaKind, parcel: Parcel, name: string | undefined): string {
  const byName = name === undefined ? undefined : mimeTypeOf(name)
  if (kind === 'document') return byName ?? parcel.mimeType ?? DEFAULT_MIME_TYPE.document
  if (kind === 'sticker' && parcel.mimeType !== DEFAULT_MIME_TYPE.sticker) {
    throw new ArgoticError(
      'INVALID_ARGUMENT',
      'A sticker has to be a WebP image, or the client needs the option "converter"'
    )
  }
  const known = parcel.mimeType ?? byName ?? DEFAULT_MIME_TYPE[kind]
  // The same containers serve for a video and for only its sound.
  return kind === 'audio' ? known.replace('video/', 'audio/') : known
}
