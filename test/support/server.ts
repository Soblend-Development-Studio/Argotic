import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { ServerConnection, type ServerConnectionHandler } from '../../src/testing/connection.ts'
import type { ServerIdentity } from '../../src/testing/noise.ts'

/** Listens for clients and leaves what to do with them to the test. */
export async function startNodeServer(
  context: TestContext,
  identity: ServerIdentity,
  handler: Partial<ServerConnectionHandler>
): Promise<string> {
  const connections: ServerConnection[] = []
  const server = createServer()
  server.on('upgrade', (request, stream) => {
    connections.push(
      new ServerConnection(request, stream, identity, {
        onLogin: connection => handler.onLogin?.(connection),
        onNode: (connection, node) => handler.onNode?.(connection, node),
        onClose: connection => handler.onClose?.(connection)
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => {
    for (const connection of connections) connection.destroy()
    server.close()
  })
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/chat`
}
