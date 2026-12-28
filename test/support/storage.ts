import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { node } from '../../src/binary/node.ts'
import { Media } from '../../src/media/media.ts'
import { collect } from '../../src/media/pieces.ts'
import type { Ask } from '../../src/session/usync.ts'

/** What the server does with a request. `file` is what it should answer to a download. */
export type Reply = (response: ServerResponse, request: IncomingMessage, file: Buffer) => void

export interface Storage {
  host: string
  /** Method and range of everything that was requested. */
  requests: string[]
  /** How the next requests fail, before going back to normal. */
  failures: Reply[]
}

const store = (response: ServerResponse, request: IncomingMessage, files: Buffer[]) =>
  collect(request).then(contents => {
    response.end(JSON.stringify({ direct_path: `/files/${files.push(contents) - 1}` }))
  })

const serve: Reply = (response, { headers }, file) => {
  const start = Number(/\d+/.exec(headers.range ?? '')?.[0] ?? 0)
  response.writeHead(start > 0 ? 206 : 200).end(file.subarray(start))
}

/** A server of files that can fail in any way. */
export async function startStorage(context: TestContext): Promise<Storage> {
  const requests: string[] = []
  const failures: Reply[] = []
  const files: Buffer[] = []
  const server = createServer((request, response) => {
    const { method, headers, url } = request
    requests.push(`${method} ${headers.range ?? ''}`.trim())
    const file = files[Number(/^\/files\/(\d+)/.exec(url!)?.[1])]
    const failure = failures.shift()
    if (failure) failure(response, request, file)
    else if (method === 'POST') void store(response, request, files)
    else serve(response, request, file)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, requests, failures }
}

export interface TestMedia extends Media {
  /** One for each time that the chat server was asked where to upload. */
  permissions: string[]
  /** What the chat server answers. */
  ask: Ask
}

export function openMedia(context: TestContext, ...hosts: string[]): TestMedia {
  const permissions: string[] = []
  const ask: Ask = () => {
    const auth = `permission-${permissions.length + 1}`
    permissions.push(auth)
    const list = hosts.map(hostname => node('host', { hostname }))
    const connection = node('media_conn', { auth, ttl: '300', auth_ttl: '21600' }, list)
    return Promise.resolve(node('iq', {}, [connection]))
  }
  const media: TestMedia = Object.assign(
    new Media(query => media.ask(query), { isSecure: false }),
    {
      permissions,
      ask
    }
  )
  context.after(() => media.close())
  return media
}
