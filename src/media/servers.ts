import { setTimeout as sleep } from 'node:timers/promises'
import { childrenOf, findChild, node } from '../binary/node.ts'
import { ArgoticError, MediaError } from '../errors.ts'
import type { Ask } from '../session/usync.ts'
import { WHATSAPP_ORIGIN } from '../transport/connection.ts'
import { isEncrypted, type MediaKind, type RemoteFile } from './file.ts'
import { bodyOf, type HttpClient } from '../transport/http.ts'
import type { Parcel } from './parcel.ts'
import { collect } from './pieces.ts'

const MAX_ATTEMPTS = 4
const RETRY_DELAY_MS = 500
const DEFAULT_LIFETIME_S = 300
/** Nothing is started with a permission that is about to end. */
const LIFETIME_MARGIN_S = 30
const HEADERS = { origin: WHATSAPP_ORIGIN, referer: `${WHATSAPP_ORIGIN}/` }

const UPLOAD_TYPE: Record<MediaKind, string> = {
  audio: 'audio',
  document: 'document',
  image: 'image',
  sticker: 'image',
  video: 'video'
}

const DOWNLOAD_TYPE: Record<RemoteFile['kind'], string> = {
  ...UPLOAD_TYPE,
  'app-state': 'md-app-state',
  history: 'md-msg-hist'
}

/** The address of a file has a signature that ends, and then the file itself is deleted. */
const EXPIRED: ReadonlySet<number> = new Set([403, 404, 410])
const TEMPORARY: ReadonlySet<number> = new Set([408, 425, 429])
const UNAUTHORISED: ReadonlySet<number> = new Set([401, 403])

/** What the chat server tells about the ones that keep the files. */
interface Access {
  auth: string
  hosts: string[]
  /** Since then there may be better servers, although the permission is still valid. */
  refreshAt: number
  expiresAt: number
}

export interface StoredFile {
  directPath: string
  url: string | undefined
  handle: string | undefined
}

/** Uploads and downloads files as they are, going from one server to another when they fail. */
export class MediaServers {
  private readonly ask: Ask
  private readonly http: HttpClient
  private readonly scheme: string
  private access: Access | undefined
  private asking: Promise<Access> | undefined

  constructor(ask: Ask, http: HttpClient, isSecure: boolean) {
    this.ask = ask
    this.http = http
    this.scheme = isSecure ? 'https' : 'http'
  }

  /** Asks for the permission before it is needed. If it fails, whoever needs it asks again. */
  prepare(): void {
    this.currentAccess().catch(() => undefined)
  }

  async upload(kind: MediaKind, parcel: Parcel, signal: AbortSignal): Promise<StoredFile> {
    const isPublic = parcel.key.length === 0
    const hash = isPublic ? parcel.sha256 : parcel.encryptedSha256
    const token = hash.toString('base64url')
    const type = UPLOAD_TYPE[kind]
    const path = isPublic ? `/newsletter/newsletter-${type}/${token}` : `/mms/${type}/${token}`
    for (let attempt = 1; ; attempt++) {
      try {
        const { auth, hosts } = await this.currentAccess()
        const query = `auth=${encodeURIComponent(auth)}&token=${token}`
        const address = this.locate(hosts, attempt, `${path}?${query}`)
        return await this.post(address, parcel, signal)
      } catch (error) {
        await recover(error, attempt, signal)
        if (error instanceof MediaError && UNAUTHORISED.has(error.status ?? 0)) {
          this.access = undefined
        }
      }
    }
  }

  /** If the connection fails in the middle, it goes on from there with another one. */
  async *download(file: RemoteFile, signal: AbortSignal): AsyncGenerator<Buffer> {
    let received = 0
    let attempt = 1
    for (;;) {
      const start = received
      try {
        for await (const piece of this.get(file, attempt, start, signal)) {
          received += piece.length
          yield piece
        }
        return
      } catch (error) {
        if (received > start) attempt = 1
        await recover(error, attempt++, signal)
      }
    }
  }

  private async post(address: URL, parcel: Parcel, signal: AbortSignal): Promise<StoredFile> {
    const answer = await this.http.send(address, {
      method: 'POST',
      headers: {
        ...HEADERS,
        'content-type': 'application/octet-stream',
        'content-length': parcel.uploadSize
      },
      body: parcel.contents(),
      signal
    })
    const { statusCode: status = 0 } = answer
    if (status !== 200) {
      answer.destroy()
      const canRetry = status >= 500 || TEMPORARY.has(status) || UNAUTHORISED.has(status)
      const reason = canRetry ? 'unreachable' : 'rejected'
      throw new MediaError(reason, `The upload was answered with ${status}`, { status })
    }
    return readStoredFile(await collect(bodyOf(answer)))
  }

  private async *get(
    file: RemoteFile,
    attempt: number,
    start: number,
    signal: AbortSignal
  ): AsyncGenerator<Buffer> {
    // Downloads need no permission, so the servers that are known serve even without a session.
    const { hosts } = this.access ?? (await this.currentAccess())
    const address = this.locate(hosts, attempt, downloadPath(file))
    const range = start > 0 ? { range: `bytes=${start}-` } : {}
    const answer = await this.http.send(address, { headers: { ...HEADERS, ...range }, signal })
    const { statusCode: status = 0 } = answer
    if (status !== 200 && status !== 206) {
      answer.destroy()
      const isTemporary = status >= 500 || TEMPORARY.has(status)
      const reason = EXPIRED.has(status) ? 'expired' : isTemporary ? 'unreachable' : 'rejected'
      throw new MediaError(reason, `The download was answered with ${status}`, { status })
    }
    let repeated = status === 200 ? start : 0
    for await (const piece of bodyOf(answer)) {
      const fresh = piece.subarray(repeated)
      repeated -= piece.length - fresh.length
      if (fresh.length > 0) yield fresh
    }
  }

  private locate(hosts: readonly string[], attempt: number, path: string): URL {
    const { origin } = new URL(`${this.scheme}://${hosts[(attempt - 1) % hosts.length]}`)
    const address = new URL(path, origin)
    // The path comes from whoever sent the file, who must not choose where to connect.
    if (address.origin !== origin) {
      throw new MediaError('rejected', 'The address of the file is not valid')
    }
    return address
  }

  private currentAccess(): Promise<Access> {
    const now = Date.now()
    const { access } = this
    if (!access || now >= access.expiresAt) return this.renewAccess()
    // Nobody waits for this one, so neither does its failure matter.
    if (now >= access.refreshAt) this.renewAccess().catch(() => undefined)
    return Promise.resolve(access)
  }

  private renewAccess(): Promise<Access> {
    this.asking ??= this.requestAccess().finally(() => (this.asking = undefined))
    return this.asking
  }

  private async requestAccess(): Promise<Access> {
    const answer = await this.ask({
      xmlns: 'w:m',
      type: 'set',
      repeatable: true,
      content: [node('media_conn')]
    })
    const connection = findChild(answer, 'media_conn')
    const hosts = childrenOf(connection)
      .filter(({ tag, attrs }) => tag === 'host' && attrs.hostname)
      .map(({ attrs }) => attrs.hostname!)
    const { auth, ttl, auth_ttl: authTtl = ttl } = connection?.attrs ?? {}
    if (!auth || hosts.length === 0) {
      throw new MediaError('unreachable', 'WhatsApp did not say where files are kept')
    }
    this.access = { auth, hosts, refreshAt: endOf(ttl), expiresAt: endOf(authTtl) }
    return this.access
  }
}

function endOf(lifetime = String(DEFAULT_LIFETIME_S)): number {
  return Date.now() + (Number(lifetime) - LIFETIME_MARGIN_S) * 1000
}

/** Waits before trying again, or throws if there is no point in it. */
async function recover(cause: unknown, attempt: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  // Only the failures of the network arrive without being ours.
  const error =
    cause instanceof ArgoticError && cause.code !== 'CONNECTION_FAILED'
      ? cause
      : new MediaError('unreachable', 'The servers of files could not be reached', { cause })
  const isTemporary = error instanceof MediaError && error.reason === 'unreachable'
  if (!isTemporary || attempt >= MAX_ATTEMPTS) throw error
  await sleep(RETRY_DELAY_MS * 2 ** (attempt - 1), undefined, { signal }).catch(() => {
    signal.throwIfAborted()
  })
}

function downloadPath(file: RemoteFile): string {
  const { kind, directPath, encryptedSha256 } = file
  if (!directPath.startsWith('/')) {
    throw new MediaError('rejected', 'The message does not say where its file is')
  }
  if (!isEncrypted(file)) return directPath
  const separator = directPath.includes('?') ? '&' : '?'
  const hash = encryptedSha256.toString('base64url')
  return `${directPath}${separator}hash=${hash}&mms-type=${DOWNLOAD_TYPE[kind]}&__wa-mms=`
}

function readStoredFile(body: Buffer): StoredFile {
  let answer: Record<string, unknown> = {}
  try {
    answer = JSON.parse(body.toString()) as Record<string, unknown>
  } catch {
    // The same as an answer without the path.
  }
  const { direct_path: directPath, url, handle } = answer
  if (typeof directPath !== 'string') {
    throw new MediaError('unreachable', 'The answer to the upload does not say where the file is')
  }
  return {
    directPath,
    url: typeof url === 'string' ? url : undefined,
    handle: typeof handle === 'string' ? handle : undefined
  }
}
