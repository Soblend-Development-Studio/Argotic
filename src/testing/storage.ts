import type { IncomingMessage, ServerResponse } from 'node:http'
import { node, type BinaryNode } from '../binary/node.ts'
import { aesCbcEncrypt, hmacSha256, randomBytes, sha256 } from '../crypto/primitives.ts'
import { MEDIA_KEY_SIZE, MEDIA_MAC_SIZE, deriveFileKeys } from '../media/cipher.ts'
import type { RemoteFile } from '../media/file.ts'
import { collect } from '../media/pieces.ts'

const UPLOAD_PATH = /^\/(mms|newsletter)\/[\w-]+\/([\w-]+)$/
const LIFETIME = { ttl: '300', auth_ttl: '21600' }

/** The servers where the files of the messages are. */
export class MockStorage {
  private readonly auth = randomBytes(24).toString('base64url')
  private readonly files = new Map<string, Buffer>()
  private readonly expired = new Map<string, Buffer>()
  private count = 0

  /** What the clients need to use it. */
  describe(host: string): BinaryNode {
    return node('media_conn', { auth: this.auth, ...LIFETIME }, [
      node('host', { hostname: host, type: 'primary' })
    ])
  }

  async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, `http://${request.headers.host}`)
    if (request.method === 'POST') await this.receive(url, request, response)
    else this.send(url, request, response)
  }

  /** Encrypts and keeps a file that is for the application, not for a message. */
  deposit(kind: RemoteFile['kind'], contents: Buffer): RemoteFile {
    const key = randomBytes(MEDIA_KEY_SIZE)
    const { iv, cipherKey, macKey } = deriveFileKeys(kind, key)
    const ciphertext = aesCbcEncrypt(cipherKey, iv, contents)
    const mac = hmacSha256(macKey, Buffer.concat([iv, ciphertext])).subarray(0, MEDIA_MAC_SIZE)
    const sealed = Buffer.concat([ciphertext, mac])
    return {
      kind,
      size: contents.length,
      directPath: this.store(sealed),
      key,
      sha256: sha256(contents),
      encryptedSha256: sha256(sealed)
    }
  }

  /** Stops serving every file, although the phones that have them can upload them again. */
  expire(): void {
    for (const [path, contents] of this.files) this.expired.set(path, contents)
    this.files.clear()
  }

  /** Returns the new path of a file that expired. */
  restore(directPath: string): string | undefined {
    const contents = this.expired.get(directPath.split('?')[0])
    return contents && this.store(contents)
  }

  private async receive(
    url: URL,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const [, area, token] = UPLOAD_PATH.exec(url.pathname) ?? []
    const contents = await collect(request)
    if (url.searchParams.get('auth') !== this.auth) {
      response.writeHead(401).end()
      return
    }
    if (sha256(contents).toString('base64url') !== token) {
      response.writeHead(400).end()
      return
    }
    const directPath = this.store(contents)
    const handle = area === 'newsletter' ? `4::${token}` : undefined
    const answer = { url: new URL(directPath, url).href, direct_path: directPath, handle }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
  }

  private send(url: URL, { headers }: IncomingMessage, response: ServerResponse): void {
    const contents = this.files.get(url.pathname)
    if (!contents) {
      response.writeHead(this.expired.has(url.pathname) ? 410 : 404).end()
      return
    }
    const start = Number(/^bytes=(\d+)-$/.exec(headers.range ?? '')?.[1] ?? 0)
    response
      .writeHead(start > 0 ? 206 : 200, { 'content-length': contents.length - start })
      .end(contents.subarray(start))
  }

  private store(contents: Buffer): string {
    const path = `/v/t62.7118-24/${++this.count}_n.enc`
    this.files.set(path, contents)
    return `${path}?ccb=11-4&oh=${randomBytes(12).toString('hex')}`
  }
}
