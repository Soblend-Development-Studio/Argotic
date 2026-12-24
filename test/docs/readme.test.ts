import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import type { Message } from '../../src/index.ts'
import { talkWithBaileys } from '../support/baileys.ts'
import { until } from '../support/session.ts'
import { Client, installed, sqliteStore } from './installed.ts'
import { openSandbox } from './sandbox.ts'
import { readSnippets } from './snippets.ts'

const run = promisify(execFile)

const VERSIONS = [
  {
    document: 'README.md',
    commands: { add: '!add 2 3', help: '!add\n!help' }
  },
  {
    document: 'README.es.md',
    commands: { add: '!suma 2 3', help: '!suma\n!ayuda' }
  }
]

for (const { document, commands } of VERSIONS) {
  const [bot, code, router, sessions, testing, baileys] = await readSnippets(document)

  test(`${document}: the bot answers, also after starting again`, async context => {
    const sandbox = await openSandbox(context)
    const { ana, output, owner } = sandbox
    await sandbox.run(bot)
    assert.match(output[0], /[▀▄█]/)
    assert.match(output.at(-1)!, /5215550000001$/)
    await ana.send(owner, 'ping')
    assert.equal((await ana.next('message')).text, 'pong')

    await installed.clients[0].close()
    output.length = 0
    await sandbox.run(bot)
    assert.equal(output.length, 1)
    await ana.send(owner, 'ping')
    assert.equal((await ana.next('message')).text, 'pong')
    assert.deepEqual(installed.errors, [])
  })

  test(`${document}: a client is linked with a code`, async context => {
    const sandbox = await openSandbox(context)
    installed.onQr = () => undefined
    const linked = sandbox.run(code)
    await until(() => sandbox.output.length > 0)
    const [shown] = /\w{4}-\w{4}$/.exec(sandbox.output[0])!
    // The example is for another number, and only the phone that owns it can use the code.
    await sandbox.server.phone('5215550000000').enterCode(shown)
    await linked
    assert.equal(installed.clients[0].account?.phone, '5215550000000')
  })

  test(`${document}: the commands work`, async context => {
    const sandbox = await openSandbox(context)
    const { ana, owner } = sandbox
    await sandbox.run(router)
    await ana.send(owner, commands.add)
    assert.equal((await ana.next('message')).text, 'Total: 5')
    await ana.send(owner, commands.help.split('\n')[1])
    assert.equal((await ana.next('message')).text, commands.help)
    assert.deepEqual(installed.errors, [])
  })

  test(`${document}: many sessions in one process`, async context => {
    const sandbox = await openSandbox(context)
    const { ana, output, owner } = sandbox
    await sandbox.run(sessions)
    await ana.send(owner, 'hola')
    await until(() => output.at(-1)!.endsWith('-42 Ana hola'))
    assert.deepEqual(installed.errors, [])
  })

  test(`${document}: the test of a bot passes`, async context => {
    const { folder } = await openSandbox(context)
    await writeFile(join(folder, 'bot.test.mjs'), testing.code)
    // Without this, the inner tests would report to the process that runs these ones.
    const env = { ...process.env, NODE_TEST_CONTEXT: undefined }
    const args = ['--test', '--test-reporter=tap', 'bot.test.mjs']
    const { stdout } = await run(process.execPath, args, { cwd: folder, env })
    assert.match(stdout, /^# pass 1$/m)
  })

  test(`${document}: a session of Baileys goes on`, async context => {
    const sandbox = await openSandbox(context)
    const { ana, folder, owner, server } = sandbox
    await talkWithBaileys(server, owner, ana, join(folder, 'auth_info_baileys'))
    await sandbox.run(baileys)
    installed.onQr = () => assert.fail('It should be linked already')
    const client = new Client({ store: sqliteStore('bot.db') })
    await client.connect()
    const received = once(client, 'message') as Promise<[Message]>
    await ana.send(owner, 'hola otra vez')
    assert.equal((await received)[0].text, 'hola otra vez')
  })
}
