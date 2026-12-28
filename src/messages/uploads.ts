import { webcrypto } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { BoundedMap } from '../bounded-map.ts'
import { Limiter } from '../limiter.ts'
import type { Converter } from '../media/converter.ts'
import type { Media, UploadOptions } from '../media/media.ts'
import { isLocal, isMediaFile, type MediaSource } from '../media/source.ts'
import { attachmentIn, readyFile, type Attachment, type SentFile } from './attachments.ts'
import { convertFile, drawThumbnail } from './conversion.ts'
import type { OutgoingContent } from './outgoing.ts'

/** WhatsApp Web does the same with the files that it sends again. */
const REUSE_MS = 2 * 24 * 3600 * 1000
const MAX_UPLOADS = 128
const MAX_REMOTE_AT_ONCE = 4
/** What can only be read once is kept in memory if it is not larger. */
const MAX_BYTES = 4 * 1024 * 1024
/** Images need it for their thumbnails too. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024

interface Upload {
  file: Promise<SentFile>
  expiresAt: number
}

/** Takes the files of the messages to the servers, and remembers the ones that are already there. */
export class Uploads {
  private readonly media: Media
  private readonly converter: Converter | undefined
  private readonly remote = new Limiter(MAX_REMOTE_AT_ONCE)
  private readonly recent = new BoundedMap<Upload>(MAX_UPLOADS)

  constructor(media: Media, converter: Converter | undefined) {
    this.media = media
    this.converter = converter
  }

  /** The file of a message, ready to be sent. Undefined if it has none. */
  async prepare(content: OutgoingContent, forChannel: boolean): Promise<SentFile | undefined> {
    const attachment = attachmentIn(content, forChannel)
    if (!attachment) return undefined
    const ready = readyFile(attachment, forChannel)
    if (ready) return ready
    const { source } = attachment
    const { signal } = this.media
    const options = { forChannel, signal }
    if (isLocal(source) || isMediaFile(source)) return this.uploadOnce(attachment, options)
    return this.remote.run(async () => {
      signal.throwIfAborted()
      return this.uploadOnce(await this.readAhead(attachment), options)
    })
  }

  private async uploadOnce(attachment: Attachment, options: UploadOptions): Promise<SentFile> {
    const isUnique = options.forChannel || attachment.viewOnce
    const id = isUnique ? undefined : await identify(attachment)
    if (id === undefined) return this.upload(attachment, options)
    const previous = this.recent.get(id)
    if (previous && Date.now() < previous.expiresAt) return previous.file
    const file = this.upload(attachment, options)
    this.recent.set(id, { file, expiresAt: Date.now() + REUSE_MS })
    file.catch(() => this.recent.delete(id))
    return file
  }

  private async upload(attachment: Attachment, options: UploadOptions): Promise<SentFile> {
    const { media, converter } = this
    const store = async () => {
      const converted = await convertFile(attachment, { media, converter })
      const { kind, source, fileName, mimeType } = converted
      return media.upload(kind, source, { ...options, fileName, mimeType })
    }
    const [file, thumbnail] = await Promise.all([store(), drawThumbnail(attachment, converter)])
    return { ...file, thumbnail }
  }

  private async readAhead(attachment: Attachment): Promise<Attachment> {
    const { kind, source, fileName } = attachment
    const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_BYTES
    const { name, start, whole } = await this.media.peek(source, limit)
    return { ...attachment, source: start ?? whole, fileName: fileName ?? name }
  }
}

/** The same for everything that would end up being the same upload. Undefined if there is no way. */
async function identify(attachment: Attachment): Promise<string | undefined> {
  const source = await fingerprint(attachment.source)
  return source && JSON.stringify({ ...attachment, source })
}

async function fingerprint(source: MediaSource): Promise<string | undefined> {
  if (isMediaFile(source)) return Buffer.from(source.sha256).toString('base64')
  if (!isLocal(source)) return undefined
  if (source instanceof Uint8Array) {
    // Not in this thread, where a large file would make the other messages wait.
    const digest = await webcrypto.subtle.digest('SHA-256', source)
    return Buffer.from(digest).toString('base64')
  }
  const { size, mtimeMs } = await stat(source.path)
  return `${resolve(source.path)} ${size} ${mtimeMs}`
}
