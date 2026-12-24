import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { CommandRouter, type Client, type CommandContext } from '../../src/index.ts'
import type { MockPhone } from '../../src/testing/index.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { startServer, until } from '../support/session.ts'

declare module '../../src/client/middleware.ts' {
  interface ContextState {
    author?: string
  }
}

async function startScene(
  context: TestContext
): Promise<{ client: Client; phone: MockPhone; ana: MockPhone }> {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  return { client: await linkClient(createClient(context, server), phone), phone, ana }
}

test('each middleware surrounds the ones that follow', async context => {
  const { client, phone, ana } = await startScene(context)
  const log: string[] = []
  client.use(async ({ message, state }, next) => {
    state.author = message.sender.phone
    log.push('first')
    await next()
    log.push('end of the first')
  })
  client.use(async ({ message, state }, next) => {
    log.push(`second, for ${state.author}`)
    if (message.text !== 'spam') await next()
  })
  client.on('message', ({ text }) => log.push(`listener: ${text}`))
  await ana.send(phone, 'spam')
  await until(() => log.length === 3)
  assert.deepEqual(log.splice(0), ['first', 'second, for 5215550002', 'end of the first'])
  await ana.send(phone, 'hola')
  await until(() => log.length === 4)
  assert.deepEqual(log, ['first', 'second, for 5215550002', 'listener: hola', 'end of the first'])
})

test('a middleware that fails is an error event', async context => {
  const { client, phone, ana } = await startScene(context)
  client.use(async ({ message }, next) => {
    if (message.text === 'uno') throw new Error('no puedo')
    await next()
    await next()
  })
  const first = next(client, 'connection').catch((error: unknown) => error)
  await ana.send(phone, 'uno')
  assert.match(String(await first), /no puedo/)
  const second = next(client, 'connection').catch((error: unknown) => error)
  await ana.send(phone, 'dos')
  assert.match(String(await second), /more than once/)
})

test('plugins are ready before the client connects', async context => {
  const server = await startServer(context)
  const client = createClient(context, server)
  const log: string[] = []
  client.on('connection', ({ status }) => log.push(status))
  client.install({
    name: 'slow',
    setup: async installed => {
      assert.equal(installed, client)
      await new Promise(resolve => setTimeout(resolve, 10))
      log.push('ready')
    }
  })
  assert.throws(() => client.install({ name: 'slow', setup: () => undefined }), {
    code: 'INVALID_ARGUMENT'
  })
  await linkClient(client, server.phone('5215550001'))
  assert.deepEqual(log, ['ready', 'connecting', 'open'])

  const failed = next(client, 'connection').catch((error: unknown) => error)
  client.install({ name: 'late', setup: () => Promise.reject(new Error('broken')) })
  assert.equal(((await failed) as { code?: string }).code, 'PLUGIN_FAILED')
})

test('a client whose plugin fails does not connect', async context => {
  const server = await startServer(context)
  const client = createClient(context, server)
  client.install({
    name: 'broken',
    setup: () => {
      throw new Error('no database')
    }
  })
  await assert.rejects(client.connect(), error => {
    assert.equal((error as { code?: string }).code, 'PLUGIN_FAILED')
    assert.match(String((error as Error).cause), /no database/)
    return true
  })
  assert.equal(client.connection.status, 'closed')
})

test('calls the function of each command', async context => {
  const { client, phone, ana } = await startScene(context)
  const calls: Pick<CommandContext, 'args' | 'command' | 'rest'>[] = []
  const router = new CommandRouter(['!', '/'])
  router
    .command('ping', ({ message }) => message.reply('pong'), { description: 'Answers pong' })
    .command('Encuesta', ({ command, args, rest }) => calls.push({ command, args, rest }), {
      aliases: ['poll']
    })
  client.use(router.middleware)
  const others: (string | undefined)[] = []
  client.on('message', ({ text }) => others.push(text))
  for (const text of [
    '!PING',
    '/encuesta “¿Qué color?”  rojo "azul marino"\nverde',
    '!poll',
    '!otro',
    'ping',
    '! ping'
  ]) {
    await ana.send(phone, text)
  }
  assert.equal((await ana.next('message')).text, 'pong')
  await until(() => others.length === 3)
  assert.deepEqual(others, ['!otro', 'ping', '! ping'])
  assert.deepEqual(calls, [
    {
      command: 'encuesta',
      args: ['¿Qué color?', 'rojo', 'azul marino', 'verde'],
      rest: '“¿Qué color?”  rojo "azul marino"\nverde'
    },
    { command: 'poll', args: [], rest: '' }
  ])
  assert.deepEqual(router.commands, [
    { name: 'ping', aliases: [], description: 'Answers pong' },
    { name: 'Encuesta', aliases: ['poll'], description: undefined }
  ])
  assert.throws(() => router.command('POLL', () => undefined), { code: 'INVALID_ARGUMENT' })
  assert.throws(() => router.command('dos palabras', () => undefined), { code: 'INVALID_ARGUMENT' })
})
