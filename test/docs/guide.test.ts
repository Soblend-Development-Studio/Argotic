import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { memoryStore, type Message } from '../../src/index.ts'
import { talkWithBaileys } from '../support/baileys.ts'
import { jpeg } from '../support/files.ts'
import { until } from '../support/session.ts'
import { Client, installed } from './installed.ts'
import { openSandbox } from './sandbox.ts'
import { readSnippets } from './snippets.ts'

for (const document of ['docs/guide.md', 'docs/guia.md']) {
  test(`every example of ${document} works`, async context => {
    const sandbox = await openSandbox(context)
    const { ana, folder, output, owner, server } = sandbox
    const [luis] = ['5215550000003', '5215550000004'].map(number => server.phone(number))
    await talkWithBaileys(server, owner, ana, join(folder, 'auth_info_baileys'))
    const client = new Client({ store: memoryStore() })
    await client.connect()
    const received = once(client, 'message') as Promise<[Message]>
    await ana.send(owner, 'hola')
    const [message] = await received
    const family = server.group('Familia', [owner, ana])
    Object.assign(globalThis, { client, message, group: family.jid })

    for (const { code, language, origin } of await readSnippets(document)) {
      // The session of Baileys needs a place that is still free.
      const free = code.includes('importBaileysSession') ? code.replace('bot.db', 'free.db') : code
      await assert.doesNotReject(sandbox.run({ code: free, language }), `The example in ${origin}`)
    }

    // Now happens what the listeners of the examples were waiting for.
    const before = output.length
    family.add([luis])
    await ana.send(owner, { image: jpeg(640, 480) })
    await ana.send(family, { location: { latitude: 19.4, longitude: -99.1 } })
    const poll = await client.send(ana.jid, { poll: { question: '¿Té?', options: ['Sí', 'No'] } })
    const isPoll = async (): Promise<Message> => {
      const next = await ana.next('message')
      return next.id === poll.id ? next : isPoll()
    }
    await ana.vote(await isPoll(), ['Sí'])
    ana.call(owner)
    assert.equal((await ana.next('call')).state, 'rejected')
    await until(() => output.slice(before).some(line => line.startsWith('19.4 -99.1')))
    await until(() => output.slice(before).some(line => line.includes('Sí')))
    const isSaved = async () => (await readdir('received')).some(name => name.endsWith('.jpg'))
    while (!(await isSaved())) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(installed.errors, [])
  })
}
