import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs, stripVTControlCharacters } from 'node:util'
import {
  ArgoticError,
  Client,
  renderQr,
  type HistoryPart,
  type Message,
  type PollVote
} from '../../src/index.ts'
import { sqliteStore } from '../../src/store/sqlite.ts'

/*
 * What a linked account can do, against WhatsApp. Somebody with a phone has to scan the code and to
 * say what the phone shows. Nobody else sees anything: everything happens in the chat of the account
 * with itself and in a group where it is alone.
 *
 *   npm run test:account
 *   npm run test:account -- --phone 5215550000001    to link with a code instead of a QR
 *   npm run test:account -- --guest                  to try as well with somebody who agrees to it
 */

const ROOT = join(import.meta.dirname, '../..')
const FOLDER = join(ROOT, '.argotic')
const REPORT = join(FOLDER, 'account.log')
const SESSION = 'account'
const WHATSAPP_CHANNEL = 'https://whatsapp.com/channel/0029Va4K0PZ5a245NkngBA2M'
const PATIENCE_MS = 120_000
/** What the guest has to write, so that nobody else who writes meanwhile is taken for them. */
const GREETING = 'prueba argotic'

const { values: flags } = parseArgs({
  options: { phone: { type: 'string' }, guest: { type: 'boolean' } }
})
const terminal = createInterface({ input: process.stdin, output: process.stdout })
const past: HistoryPart[] = []
const failed: string[] = []

mkdirSync(FOLDER, { recursive: true })
rmSync(REPORT, { force: true })
const store = sqliteStore(join(FOLDER, 'account.db'))
const isLinked = (await store.sessions()).includes(SESSION)

/** Shows something, and leaves it in the report. */
function say(text: string): void {
  console.log(text)
  appendFileSync(REPORT, `${stripVTControlCharacters(text)}\n`)
}

/** Everything is tried, even if something before it fails. */
async function check(what: string, action: () => Promise<string | void>): Promise<void> {
  const startedAt = performance.now()
  try {
    const detail = await action()
    const elapsed = (performance.now() - startedAt).toFixed(0)
    say(`ok      ${what} (${elapsed} ms)${detail ? `: ${detail}` : ''}`)
  } catch (error) {
    failed.push(what)
    say(`FAILED  ${what}: ${describe(error as Error)}`)
  }
}

function describe(error: Error): string {
  const code = error instanceof ArgoticError ? `${error.code}: ` : ''
  const cause = error.cause instanceof Error ? `, because of ${describe(error.cause)}` : ''
  return `${code}${error.message}${cause}`
}

/** Asks what only the phone shows. */
async function confirm(question: string): Promise<void> {
  const answer = await terminal.question(`\n${question} (s/n) `)
  assert.match(answer.trim(), /^s/i, 'The phone shows something else')
}

function open(): Client {
  const client = new Client({
    store,
    session: SESSION,
    device: { name: 'Argotic (prueba)' },
    history: 'recent'
  })
  client.on('qr', ({ text }) => {
    if (!flags.phone) console.log(`\n${renderQr(text)}\nEscanéalo desde Dispositivos vinculados.`)
  })
  client.on('history', chat => void past.push(chat))
  client.on('error', error => say(`error   ${describe(error)}`))
  client.on('undecryptable', ({ reason }) => say(`error   A message cannot be read: ${reason}`))
  return client
}

/** Waits for something that somebody has to do on the phone. */
function byHand<Event>(listen: (resolve: (event: Event) => void) => void): Promise<Event> {
  return new Promise((resolve, reject) => {
    const giveUp = () => reject(new Error(`Nothing happened in ${PATIENCE_MS / 1000} s`))
    setTimeout(giveUp, PATIENCE_MS).unref()
    listen(resolve)
  })
}

async function connect(client: Client): Promise<void> {
  const connected = client.connect()
  if (flags.phone && !isLinked) {
    const code = await client.requestPairingCode(flags.phone)
    console.log(`\nEscribe este código en el teléfono: ${code}\n`)
  }
  await connected
}

let client = open()
await check(isLinked ? 'Connects the account' : 'Links the account', () => connect(client))
if (!client.account) process.exit(1)
const self = client.account.jid

await check('Measures how long WhatsApp takes to accept a text', async () => {
  const times: number[] = []
  for (let index = 1; index <= 20; index++) {
    const startedAt = performance.now()
    await client.send(self, `Prueba ${index} de 20`)
    times.push(performance.now() - startedAt)
  }
  times.sort((one, other) => one - other)
  return `p50 ${times[9].toFixed(0)} ms, p95 ${times[18].toFixed(0)} ms, max ${times[19].toFixed(0)} ms`
})

let fromPhone: Message | undefined
await check('Reads what the phone writes', async () => {
  console.log('\nEscribe cualquier cosa en el chat contigo mismo, desde el teléfono.')
  fromPhone = await byHand<Message>(resolve => {
    client.on('message', message => {
      if (message.fromMe && message.chat === self) resolve(message)
    })
  })
  assert.equal(typeof fromPhone.text, 'string')
})

await check('Replies, reacts, edits and deletes', async () => {
  if (fromPhone) {
    await client.send(self, 'Esta es una respuesta', { quote: fromPhone })
    await client.react(fromPhone, '👍')
  }
  const edited = await client.send(self, 'Este texto se va a corregir')
  await client.edit(edited, 'Este texto está corregido')
  const deleted = await client.send(self, 'Este mensaje tiene que desaparecer')
  await client.delete(deleted)
  await confirm(
    '¿Se ven en el teléfono la respuesta, la reacción, el texto corregido y el eliminado?'
  )
})

await check('Sends a poll, a place and a contact', async () => {
  await client.send(self, { poll: { question: '¿Funciona?', options: ['Sí', 'No'] } })
  await client.send(self, { location: { latitude: 19.4326, longitude: -99.1332, name: 'Zócalo' } })
  await client.send(self, { contacts: [{ name: 'Esta cuenta', phone: client.account!.phone! }] })
  console.log('\nVota en la encuesta desde el teléfono.')
  const { options } = await byHand<PollVote>(resolve => client.on('pollVote', resolve))
  return `the vote is ${options.join(', ')}`
})

await check('Sends files and downloads them again', async () => {
  const picture = await readFile(join(ROOT, 'assets/icon/argotic-icon-512.png'))
  const sent = await client.send(self, { image: picture, caption: 'Una imagen' })
  assert.deepEqual(await sent.download(), picture)
  await client.send(self, { document: { path: join(ROOT, 'LICENSE') }, fileName: 'LICENSE.txt' })
  await confirm('¿Se abren en el teléfono la imagen y el documento?')
})

await check('Knows about the account', async () => {
  const [{ person }] = await client.contacts.lookup([client.account!.phone!])
  assert.equal(person?.jid, self)
  const { about } = (await client.contacts.info([self]))[0]
  const [blocked, groups] = await Promise.all([client.blocklist.list(), client.groups.list()])
  await client.privacy.get()
  await client.profile.picture(self)
  return `${about ? 'with' : 'without'} a description, ${blocked.length} blocked, ${groups.length} groups`
})

await check('Creates a group, changes it and leaves', async () => {
  const { jid } = await client.groups.create('Prueba de Argotic', [])
  try {
    await client.send(jid, 'Hola, grupo')
    await client.groups.update(jid, { description: 'Se puede borrar' })
    assert.match(await client.groups.inviteLink(jid), /^https:\/\/chat\.whatsapp\.com\//)
    await client.chats.pin(jid)
    await client.chats.mute(jid)
    await confirm('¿Aparece fijado y silenciado el grupo «Prueba de Argotic»?')
    await client.chats.unpin(jid)
  } finally {
    await client.groups.leave(jid)
  }
})

if (flags.guest) {
  await check('Talks with somebody else and takes them into a group', async () => {
    console.log(`\nLa otra persona tiene que escribir a esta cuenta: ${GREETING}`)
    const message = await byHand<Message>(resolve => {
      client.on('message', message => {
        if (!message.isGroup && message.text?.toLowerCase() === GREETING) resolve(message)
      })
    })
    await message.reply('Ahora vas a ver un grupo')
    const guest = message.sender
    const { jid, members } = await client.groups.create('Prueba de Argotic', [guest.jid])
    try {
      assert.equal(members.length, 2, 'The guest is not in the group')
      await client.send(jid, 'Hola, grupo')
      for (const action of ['promote', 'remove'] as const) {
        const [{ error }] = await client.groups[action](jid, [guest.jid])
        assert.equal(error, undefined, `It could not ${action} the guest`)
      }
    } finally {
      await client.groups.leave(jid)
    }
    return guest.phone ? 'their number is visible' : 'their number is hidden'
  })
}

await check('Reads a channel', async () => {
  const { jid, picture, followers } = await client.channels.get(WHATSAPP_CHANNEL)
  const posts = await client.channels.posts(jid, { limit: 5 })
  assert.ok(picture, 'It has no picture')
  const { status } = await fetch(picture, { method: 'HEAD' })
  assert.equal(status, 200, `Its picture answers ${status}`)
  return `${followers} followers, ${posts.length} posts`
})

await check('Receives the history', async () => {
  const [longest] = past.toSorted((one, other) => other.messages.length - one.messages.length)
  assert.ok(longest, 'It only arrives when the account has just been linked')
  const messages = past.reduce((sum, { messages }) => sum + messages.length, 0)
  console.log('\nAbre WhatsApp en el teléfono. Con la aplicación cerrada no contesta.')
  const older = await client.history.before(longest.messages[0], 10)
  return `${past.length} chats, ${messages} messages, ${older.length} when asking for more`
})

await check('Connects again without the phone', async () => {
  await client.close()
  client = open()
  const startedAt = performance.now()
  await client.connect()
  const elapsed = performance.now() - startedAt
  await client.send(self, 'He vuelto')
  return `${elapsed.toFixed(0)} ms until it could send`
})

say(failed.length === 0 ? '\nEverything works' : `\n${failed.length} failed`)
const answer = await terminal.question('\n¿Desvincular este dispositivo del teléfono? (s/n) ')
if (/^s/i.test(answer.trim())) await check('Unlinks the device', () => client.logout())
await client.close()
await store.close()
terminal.close()
console.log(`\nEl resultado queda en ${REPORT}`)
