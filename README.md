<p align="center">
  <img src="https://raw.githubusercontent.com/Soblend-Development-Studio/Argotic/main/assets/icon/argotic-icon.svg" alt="" width="112">
</p>

<h1 align="center">Argotic</h1>

<p align="center">Developed By Soblend Development Studio · <a href="README.es.md">Español</a></p>

<p align="center"><a href="https://www.npmjs.com/package/argotic"><img src="https://img.shields.io/npm/v/argotic?color=F2401B" alt="npm"></a></p>

Argotic connects Node.js to WhatsApp as a linked device, to write bots and automations. It has its own implementation of the WhatsApp Web protocol, written in TypeScript, and no runtime dependencies.

> **State of the project.** This is version 0.1. Everything described here is tested against a simulated server, which Baileys can also connect to. Most of it has also been tried on WhatsApp, with one account: linking with a QR, messages, files, groups, communities, statuses, history, calls and reconnection. [Limitations](#limitations) says what has not.

## Installation

```sh
npm install argotic
```

It needs Node.js 22.13 or later.

## A bot

```js
// bot.mjs
import { Client, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })

client.on('qr', ({ text }) => console.log(renderQr(text)))

client.on('message', async message => {
  if (message.text === 'ping') await message.reply('pong')
})

await client.connect()
console.log(`Connected as ${client.account?.phone}`)
```

`node bot.mjs` draws a QR code. Scan it from the phone, in *Linked devices*. The session is stored in `bot.db`, so the next time it connects without asking for anything, and if the connection is lost it comes back by itself.

To link it without a camera, ask for a code instead. It is typed on the phone, in *Linked devices → Link with phone number*:

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })

// This event means that the client is not linked yet.
client.once('qr', async () => {
  const code = await client.requestPairingCode('5215550000000')
  console.log(`Type this code on the phone: ${code}`)
})

await client.connect()
```

## What it does

- **Messages**: text, replies, mentions, reactions, edits, deletions, polls, events, locations, contacts, pins, disappearing messages, and files that are sent and received in streaming.
- **Chats**: groups, communities, channels, statuses, history, and muting, pinning or archiving.
- **Account**: profile, privacy, blocked people, presence, contacts and calls, which can be rejected.
- **Sending queue**: priorities, limits for each session, retries, and keys that keep a message from being sent twice.
- **Bots**: middleware, plugins and a command router.
- **Many sessions** in one process, with memory, SQLite, PostgreSQL or Redis as the store.
- **Metrics and traces**, which cost nothing while nobody uses them.
- **A simulated server** to test bots without a WhatsApp account.

Events, contents and errors are fully typed. The [guide](docs/guide.md) explains all of it with examples.

## Commands

```js
import { Client, CommandRouter, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('bot.db') })
const router = new CommandRouter('!')

router.command('add', async ({ args, message }) => {
  const total = args.reduce((sum, number) => sum + Number(number), 0)
  await message.reply(`Total: ${total}`)
})

router.command('help', async ({ message }) => {
  await message.reply(router.commands.map(({ name }) => `!${name}`).join('\n'))
})

client.use(router.middleware)
client.on('qr', ({ text }) => console.log(renderQr(text)))
await client.connect()
```

## Many sessions

```js
import { SessionManager, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const sessions = new SessionManager({
  store: sqliteStore('sessions.db'),
  setup(client) {
    client.on('qr', ({ text }) => console.log(client.name, renderQr(text)))
    client.on('message', message => console.log(client.name, message.sender.name, message.text))
  }
})

// Connects the sessions that are already linked.
await sessions.start()

// Adds another one.
await sessions.open('shop-42').connect()
```

## Testing a bot

`argotic/testing` has a server that works like the one of WhatsApp, with simulated phones that scan codes, write, react and answer. It speaks the real protocol, encryption included, so the bot does not know the difference.

```js
// bot.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client, memoryStore } from 'argotic'
import { MockServer } from 'argotic/testing'

test('answers to ping', async context => {
  const server = await MockServer.start()
  const client = new Client({ store: memoryStore(), server })
  context.after(async () => {
    await client.close()
    await server.stop()
  })
  client.on('message', async message => {
    if (message.text === 'ping') await message.reply('pong')
  })

  const shop = server.phone('5215550000001')
  client.once('qr', ({ text }) => shop.scan(text))
  await client.connect()

  const customer = server.phone('5215550000002', { name: 'Ana' })
  await customer.send(shop, 'ping')
  const answer = await customer.next('message')
  assert.equal(answer.text, 'pong')
})
```

## Coming from Baileys

A session linked with Baileys can be moved without scanning again. Stop Baileys first, because two clients cannot use the same session.

```js
import { importBaileysSession } from 'argotic/migrate/baileys'
import { sqliteStore } from 'argotic/store/sqlite'
import { useMultiFileAuthState } from 'baileys'

const { state } = await useMultiFileAuthState('auth_info_baileys')
await importBaileysSession(state, { store: sqliteStore('bot.db') })
```

## Benchmarks

Argotic and Baileys receive the same load, on the same machine and from the same simulated server, which runs in another process. `npm run bench` repeats the comparison. [docs/benchmarks.md](docs/benchmarks.md) (in Spanish) has the method, every table and the cases where Argotic is slower.

<!-- benchmarks -->

|                                                   |        Argotic 0.1.0 |      Baileys 7.3.0 |
| ------------------------------------------------- | -------------------: | -----------------: |
| Incoming text, from the socket to the event (ms)  | 0.454 / 0.782 / 1.06 | 2.06 / 3.25 / 4.56 |
| Outgoing text, from `send()` to the socket (ms)   |  0.879 / 1.69 / 3.25 | 2.54 / 4.45 / 6.55 |
| Incoming texts per second                         |                4,970 |                650 |
| Outgoing texts per second                         |                3,510 |                198 |
| Memory for each session (KiB)                     |                  246 |              3,460 |
| Memory of a process with 100 sessions (MiB)       |                  134 |                486 |
| Loading the library and opening its store (ms)    |      199 / 258 / 324 |    532 / 751 / 807 |
| Connecting a session that was already linked (ms) |     27.3 / 36.4 / 46 |    171 / 225 / 291 |

Measured on 2026-12-23 with Node.js 22.23.2, AMD Ryzen 5 7520U with Radeon Graphics (8 threads), 15 GB of memory and Windows 11 Pro (x64). Rounds: 5. Where there are three figures, they are p50 / p95 / p99.

<!-- /benchmarks -->

These figures are only what each library does on the machine. The time that a message takes to travel, and what WhatsApp needs to deliver it, are the same for both and are measured separately.

## Limitations

- Argotic is not affiliated with WhatsApp. The terms of WhatsApp do not allow unofficial clients, and accounts that use one can be banned. Do not use it to send messages to people who do not expect them.
- Linking with a code, publishing in channels, joining groups, and changing the profile, the privacy or the contacts of the account have only been tested against the simulated server.
- It does not make or answer calls. It can only reject them.
- It does not have the post-quantum encryption that WhatsApp is introducing. Connections and chats use the usual one.
- It does not create thumbnails or convert files: images, videos and stickers have to be ready to be sent.
- Broadcast lists, albums, and messages of the assistants of Meta are not supported. The guide has [the complete list](docs/guide.md#what-is-missing).

## Documentation

- [Guide](docs/guide.md): every feature, with examples.
- [Benchmarks](docs/benchmarks.md), [architecture](docs/architecture.md) and [research](docs/research.md), in Spanish.
- [Examples](examples).

## License

[MIT](LICENSE). The protobuf definitions of WhatsApp and its dictionary come from Baileys, as [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) explains.
