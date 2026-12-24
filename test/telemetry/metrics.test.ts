import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Metrics, type LatencySummary } from '../../src/index.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { startServer, until } from '../support/session.ts'

function assertLatency(summary: LatencySummary, count: number): void {
  assert.equal(summary.count, count)
  const { p50, p95, p99, max } = summary
  assert.ok(p50 > 0 && p50 <= p95 && p95 <= p99 && p99 <= max * 1.01, JSON.stringify(summary))
  assert.ok(max < 5000)
}

test('counts what each session does and how long it takes', async context => {
  const metrics = new Metrics()
  context.after(() => metrics.stop())
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  const client = await linkClient(createClient(context, server, { session: 'ventas' }), phone)
  client.on('error', () => undefined)
  client.on('message', ({ text }) => {
    if (text === 'falla') throw new Error('listener')
  })
  for (const text of ['uno', 'falla', 'tres']) await ana.send(phone, text)
  await client.send(ana.jid, 'hola')
  await assert.rejects(client.send('5219999999', 'nadie'), { code: 'NOT_ON_WHATSAPP' })
  await until(() => metrics.snapshot().sessions.ventas.received === 3)
  server.disconnectAll()
  await next(client, 'connection')
  await until(() => client.connection.status === 'open')

  const { sessions, processing, sending, queries } = metrics.snapshot()
  assert.deepEqual(sessions, {
    ventas: {
      status: 'open',
      reconnections: 1,
      received: 3,
      undecryptable: 0,
      sent: 1,
      failed: 1,
      sending: 0,
      errors: 1
    }
  })
  assertLatency(processing, processing.count)
  assert.ok(processing.count >= 3)
  assertLatency(sending, 2)
  assertLatency(queries, queries.count)
  assert.ok(queries.count > 0)

  const text = metrics.toPrometheus()
  for (const line of [
    '# TYPE argotic_messages_received_total counter',
    'argotic_messages_received_total{session="ventas"} 3',
    'argotic_connected{session="ventas"} 1',
    'argotic_reconnections_total{session="ventas"} 1',
    '# TYPE argotic_sending_seconds summary',
    'argotic_sending_seconds_count 2'
  ]) {
    assert.ok(text.includes(`${line}\n`), line)
  }
  assert.match(text, /^argotic_processing_seconds\{quantile="0.99"\} 0\.\d+$/m)

  metrics.stop()
  await ana.send(phone, 'cuatro')
  assert.equal((await next(client, 'message')).text, 'cuatro')
  assert.equal(metrics.snapshot().sessions.ventas.received, 3)
})
