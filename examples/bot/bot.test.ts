import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Client, memoryStore } from 'argotic'
import { MockServer, type MockPhone } from 'argotic/testing'
import { attend } from './bot.ts'

async function openShop(context: TestContext): Promise<{ shop: MockPhone; customer: MockPhone }> {
  const server = await MockServer.start()
  const client = new Client({ store: memoryStore(), server })
  context.after(async () => {
    await client.close()
    await server.stop()
  })
  attend(client)
  const shop = server.phone('5215550000001', { name: 'Pizzeria' })
  client.once('qr', ({ text }) => shop.scan(text))
  await client.connect()
  return { shop, customer: server.phone('5215550000002', { name: 'Ana' }) }
}

test('takes an order', async context => {
  const { shop, customer } = await openShop(context)
  await customer.send(shop, '!order 1 3')
  assert.equal((await customer.next('reaction')).emoji, '👍')
  assert.equal((await customer.next('message')).text, 'We are on it: Margherita, Four cheeses')
})

test('explains itself', async context => {
  const { shop, customer } = await openShop(context)
  for (const text of ['Hello', '!order 9']) await customer.send(shop, text)
  assert.equal((await customer.next('message')).text, 'Write !help to see what I can do')
  assert.match((await customer.next('message')).text!, /for example: !order 1 3/)
})
