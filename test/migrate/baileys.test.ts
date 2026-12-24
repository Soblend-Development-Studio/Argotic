import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { useMultiFileAuthState } from 'baileys'
import { memoryStore } from '../../src/index.ts'
import { importBaileysSession, type BaileysState } from '../../src/migrate/baileys.ts'
import { talkWithBaileys } from '../support/baileys.ts'
import { createClient, next } from '../support/client.ts'
import { startServer } from '../support/session.ts'

async function createFolder(context: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'argotic-baileys-'))
  context.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

test('goes on with a session that was linked with Baileys', async context => {
  const server = await startServer(context)
  const [phone, ana, luis] = ['5215550001', '5215550002', '5215550003'].map(number =>
    server.phone(number)
  )
  const folder = await createFolder(context)
  await talkWithBaileys(server, phone, ana, folder)

  const store = memoryStore()
  const { state } = await useMultiFileAuthState(folder)
  await importBaileysSession(state, { store })
  const client = createClient(context, server, { store })
  client.on('qr', () => assert.fail('It should be linked already'))
  await client.connect()
  assert.equal(client.account?.phone, '5215550001')
  assert.equal(client.account.lid, phone.lid)

  const fromAna = next(client, 'message')
  await ana.send(phone, 'conocía a Baileys')
  await (await fromAna).reply('ahora soy Argotic')
  assert.equal((await ana.next('message')).text, 'ahora soy Argotic')

  const fromLuis = next(client, 'message')
  await luis.send(phone, 'soy nuevo')
  assert.equal((await fromLuis).text, 'soy nuevo')

  const change = phone.next('chat')
  await client.chats.pin(ana.jid)
  assert.equal((await change).type, 'pinned')
})

test('refuses what it cannot import', async context => {
  const { state } = await useMultiFileAuthState(await createFolder(context))
  const store = memoryStore()
  await assert.rejects(importBaileysSession(state, { store }), { code: 'NOT_PAIRED' })

  const creds: BaileysState['creds'] = {
    ...state.creds,
    me: { id: '5215550001:1@s.whatsapp.net' },
    account: { details: Buffer.alloc(8) }
  }
  const text = JSON.parse(JSON.stringify(creds)) as BaileysState['creds']
  await assert.rejects(importBaileysSession({ ...state, creds: text }, { store }), {
    code: 'INVALID_ARGUMENT'
  })
  await importBaileysSession({ ...state, creds }, { store, session: 'shop' })
  assert.deepEqual(await store.sessions(), ['shop'])
  await assert.rejects(importBaileysSession({ ...state, creds }, { store, session: 'shop' }), {
    code: 'INVALID_ARGUMENT'
  })
})
