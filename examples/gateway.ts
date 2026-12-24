import { createServer, type IncomingMessage } from 'node:http'
import { json } from 'node:stream/consumers'
import { ArgoticError, Metrics, SessionManager } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

/*
 * Links an account, sends messages from it and shows how it goes:
 *
 *   curl localhost:8080/shop-42/code -d '{ "phone": "5215550000001" }'
 *   curl localhost:8080/shop-42/messages -d '{ "to": "5215550000002", "text": "Hello" }'
 *   curl localhost:8080/metrics
 *
 * It only listens to this machine, because it does not ask who is calling.
 */

const metrics = new Metrics()
const sessions = new SessionManager({
  store: sqliteStore('gateway.db'),
  queue: { rate: { messages: 30, seconds: 60 } },
  setup(client) {
    client.on('error', error => console.error(client.name, error))
    client.on('connection', ({ status }) => console.log(client.name, status))
  }
})

async function answer(request: IncomingMessage): Promise<unknown> {
  const [, session, action] = request.url!.split('/')
  if (request.method !== 'POST') return undefined
  if (action === 'code') {
    const { phone } = (await json(request)) as { phone: string }
    return { code: await sessions.open(session).requestPairingCode(phone) }
  }
  const client = sessions.get(session)
  if (action !== 'messages' || !client) return undefined
  // With the same key, a request that is repeated does not send the message again.
  const { key, text, to } = (await json(request)) as { key?: string; text: string; to: string }
  const { id } = await client.send(to, text, { idempotencyKey: key })
  return { id }
}

const server = createServer((request, response) => {
  if (request.url === '/metrics') {
    response.end(metrics.toPrometheus())
    return
  }
  answer(request).then(
    result => {
      response.writeHead(result ? 200 : 404, { 'content-type': 'application/json' })
      response.end(JSON.stringify(result ?? { error: 'NOT_FOUND' }))
    },
    (error: unknown) => {
      const isKnown = error instanceof ArgoticError
      if (!isKnown) console.error(error)
      response.writeHead(isKnown ? 422 : 400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: isKnown ? error.code : 'INVALID_REQUEST' }))
    }
  )
})
async function stop(): Promise<void> {
  server.close()
  await sessions.closeAll()
  metrics.stop()
}
process.once('SIGINT', () => void stop())

await sessions.start()
server.listen(Number(process.env.PORT ?? 8080), '127.0.0.1')
