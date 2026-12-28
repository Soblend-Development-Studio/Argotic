import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { CommandRouter, type Client, type CommandContext } from '../../src/index.ts'
import type { MockPhone, MockServer } from '../../src/testing/index.ts'
import { createClient, linkClient, next } from '../support/client.ts'
import { startServer, until } from '../support/session.ts'

declare module '../../src/client/middleware.ts' {
  interface ContextState {
    author?: string
  }
}

async function startScene(
  context: TestContext
): Promise<{ server: MockServer; client: Client; phone: MockPhone; ana: MockPhone }> {
  const server = await startServer(context)
  const [phone, ana] = [server.phone('5215550001'), server.phone('5215550002')]
  return { server, client: await linkClient(createClient(context, server), phone), phone, ana }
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
    { name: 'Encuesta', aliases: ['poll'] }
  ])
  assert.throws(() => router.command('POLL', () => undefined), { code: 'INVALID_ARGUMENT' })
  assert.throws(() => router.command('dos palabras', () => undefined), { code: 'INVALID_ARGUMENT' })
})

test('only runs a command where it is allowed, and for whom it is', async context => {
  const { server, client, phone, ana } = await startScene(context)
  const [leo, eva] = [server.phone('5215550003'), server.phone('5215550004')]
  const team = server.group('Equipo', [ana, leo, phone])
  const refusals: string[] = []
  const router = new CommandRouter({
    prefix: '!',
    onRefused: ({ command, message }, { reason }) => {
      refusals.push(`${command} ${message.sender.phone}: ${reason}`)
    }
  })
  const ran: string[] = []
  const note = ({ command, message }: CommandContext) =>
    ran.push(`${command} ${message.sender.phone}`)
  router
    .command('groups', note, { groupsOnly: true })
    .command('private', note, { privateOnly: true })
    .command('admins', note, { adminsOnly: true })
    .command('ban', note, { needsAdmin: true })
    .command('owner', note, { allow: ['+52 1 555 0003'] })
    .command('even', note, { allow: ({ args }) => Promise.resolve(Number(args[0]) % 2 === 0) })
  client.use(router.middleware)
  const attempts: [MockPhone, typeof team | MockPhone, string][] = [
    [eva, phone, '!groups'],
    [ana, team, '!groups'],
    [ana, team, '!private'],
    [eva, phone, '!private'],
    [leo, team, '!admins'],
    [ana, team, '!admins'],
    [ana, team, '!ban'],
    [ana, team, '!owner'],
    [leo, team, '!owner'],
    [eva, phone, '!even 3'],
    [eva, phone, '!even 4']
  ]
  for (const [index, [who, where, text]] of attempts.entries()) {
    await who.send(where, text)
    await until(() => ran.length + refusals.length === index + 1)
  }
  assert.deepEqual(ran, [
    'groups 5215550002',
    'private 5215550004',
    'admins 5215550002',
    'owner 5215550003',
    'even 5215550004'
  ])
  assert.deepEqual(refusals, [
    'groups 5215550004: groupsOnly',
    'private 5215550002: privateOnly',
    'admins 5215550003: adminsOnly',
    'ban 5215550002: needsAdmin',
    'owner 5215550002: notAllowed',
    'even 5215550004: notAllowed'
  ])
  team.promote([phone])
  await until(() => client.groups.isAdmin(team.jid))
  await ana.send(team, '!ban')
  await until(() => ran.at(-1) === 'ban 5215550002')
})

test('each person waits their own time to repeat a command', async context => {
  const { server, client, phone, ana } = await startScene(context)
  const leo = server.phone('5215550003')
  const router = new CommandRouter({
    onRefused: ({ message }, refusal) =>
      refusal.reason === 'cooldown' && message.reply(`Espera ${refusal.seconds} s`)
  })
  router.command('dado', ({ message }) => message.reply('4'), { cooldown: 30, aliases: ['d'] })
  client.use(router.middleware)
  await ana.send(phone, '/dado')
  assert.equal((await ana.next('message')).text, '4')
  await ana.send(phone, '/d')
  assert.equal((await ana.next('message')).text, 'Espera 30 s')
  await leo.send(phone, '/dado')
  assert.equal((await leo.next('message')).text, '4')
  const now = Date.now()
  context.mock.method(Date, 'now', () => now + 31_000)
  await ana.send(phone, '/dado')
  assert.equal((await ana.next('message')).text, '4')
})

test('writes the list of its commands', () => {
  const router = new CommandRouter('!')
    .command('ping', () => undefined)
    .command('ban', () => undefined, { usage: '<número>', description: 'Saca a alguien' })
  assert.equal(router.help(), '!ping\n!ban <número> - Saca a alguien')
})
