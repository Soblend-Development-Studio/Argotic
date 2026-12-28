# Argotic guide

*Developed By Soblend Development Studio* · [Español](guia.md)

In the examples, `client` is a client that is already connected, `message` is a message that it received and `group` is the address of a group, such as `120363000000000001@g.us`. The numbers are phone numbers with their country code.

- [Connecting](#connecting)
- [Stores](#stores)
- [Receiving](#receiving)
- [Sending](#sending)
- [Files](#files)
- [Acting on messages](#acting-on-messages)
- [The sending queue](#the-sending-queue)
- [Groups and communities](#groups-and-communities)
- [Channels and statuses](#channels-and-statuses)
- [The account](#the-account)
- [History](#history)
- [Middleware, plugins and commands](#middleware-plugins-and-commands)
- [Many sessions](#many-sessions)
- [Errors](#errors)
- [Metrics and traces](#metrics-and-traces)
- [Testing](#testing)
- [Moving from Baileys](#moving-from-baileys)
- [What has no method](#what-has-no-method)
- [What is missing](#what-is-missing)

## Connecting

```js
import { Client, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  device: { name: 'My shop', browser: 'chrome' }
})

client.on('qr', ({ text }) => console.log(renderQr(text)))
client.on('connection', state => console.log(state.status))

await client.connect()
```

`connect()` resolves when messages can be sent. The first time, that is after somebody links the client. From then on the client stays connected until `close()` is called: if the connection is lost, it tries again with longer and longer waits.

### Linking

While the client is not linked, a `qr` event arrives every time there is a new code. `text` is what the code has to say. `renderQr(text)` draws it for a terminal, and `encodeQr(text)` returns its squares to draw it anywhere else. If nobody scans any of them, `connect()` rejects with `PAIRING_FAILED`, and it can be called again.

`requestPairingCode(phone)` returns a code of 8 characters instead, which is typed on the phone. A second argument chooses the code: 8 letters or digits, except 0, I, O and U.

### States

The `connection` event says how the connection is, and `client.connection` too:

| `status` | Meaning |
| --- | --- |
| `connecting` | It is opening a connection |
| `open` | Messages can be sent |
| `reconnecting` | The connection was lost. `attempt` and `delayMs` say when it tries again, and `reason` why it was lost |
| `closed` | It will not try again. `reason` says why, or is `undefined` if `close()` was called |

A session is closed for good when the phone unlinks it (`LOGGED_OUT`), when another process uses the same session (`SESSION_REPLACED`) or when WhatsApp blocks the account (`BANNED`).

```js
client.on('connection', state => {
  if (state.status !== 'closed' || !state.reason) return
  console.error(`The session ended: ${state.reason.code}`)
})
```

`close()` disconnects and leaves the session ready for the next time. When it resolves, everything is stored and the client does not use its store any more. `logout()` unlinks the client from the account and deletes everything that was stored about it.

### Options

| Option | By default | |
| --- | --- | --- |
| `store` | | Where the session is kept. See [Stores](#stores) |
| `session` | `'main'` | Name of the session in the store, which can have many |
| `device` | `{ name: 'Argotic', browser: 'chrome' }` | How the phone shows this client in its list of linked devices. The browser can be `chrome`, `edge`, `firefox`, `opera` or `safari` |
| `online` | `false` | Appear online. The phone does not show notifications in the meantime |
| `history` | `'off'` | Old messages that arrive when the client is linked: `'recent'` or `'full'`. See [History](#history) |
| `converter` | | Makes stickers and thumbnails. See [Stickers and thumbnails](#stickers-and-thumbnails) |
| `queue` | | Pace of what is sent. See [The sending queue](#the-sending-queue) |
| `reconnect` | `{ attempts: Infinity, minDelayMs: 500, maxDelayMs: 60000 }` | Waits between attempts, which are random between those limits |
| `proxy` | | `http://`, `https://` or `socks5://`, with user and password if needed. Files go through it too |
| `ca` | | Extra certificate authorities |
| `connectTimeoutMs` | `20000` | How long to wait for a connection |
| `queryTimeoutMs` | `30000` | How long to wait for each answer of WhatsApp |
| `version` | | Version of WhatsApp Web to declare. If WhatsApp says that it is too old, the client finds out the current one and uses it |
| `server` | | Another server, such as the [simulated one](#testing) |

## Stores

The store keeps the keys of the account and everything else that has to survive a restart. Whoever can read it can use the session.

| Store | Import | Needs |
| --- | --- | --- |
| `memoryStore()` | `argotic` | Nothing. Sessions are lost when the process ends |
| `sqliteStore('bot.db')` | `argotic/store/sqlite` | Nothing: it uses the SQLite of Node.js. Node.js 22 warns that it is experimental |
| `postgresStore('postgres://user:password@host/database')` | `argotic/store/postgres` | `npm install pg` |
| `redisStore('redis://host:6379')` | `argotic/store/redis` | `npm install ioredis` |

All of them can hold many sessions. They also accept a connection that is already open, which the store does not close:

```js
import Database from 'better-sqlite3'
import { postgresStore } from 'argotic/store/postgres'
import { sqliteStore } from 'argotic/store/sqlite'
import pg from 'pg'

const local = sqliteStore(new Database('bot.db'))
const shared = postgresStore({ connection: new pg.Pool({ max: 20 }), table: 'whatsapp' })
```

Before a message leaves, or is confirmed, what it changes has to be stored. In memory and in SQLite that is immediate. With PostgreSQL or Redis it is a round trip to the database, which the messages that coincide share.

Two processes cannot use the same session at once. To use another database, implement the `Store` type: `get`, `list`, `commit`, `clear`, `sessions` and `close`. Only `commit` has a difficulty, because it has to apply all of its writes or none.

## Receiving

```js
client.on('message', async message => {
  if (message.fromMe) return
  console.log(`${message.sender.name}: ${message.text}`)
  await message.markRead()
})
```

`message` events are the messages of private chats and groups. The ones written from the phone, or from other linked devices, arrive too, with `fromMe`. The ones that this client sends do not.

| Property | |
| --- | --- |
| `id`, `chat` | Identify the message |
| `sender` | Who wrote it: `jid`, `phone`, `lid`, `username` and `name` |
| `text` | The text, or the caption of a file |
| `content` | What it has. `content.type` says what it is |
| `timestamp` | When it was sent |
| `isGroup`, `fromMe`, `forwarded` | |
| `mentions`, `mentionsMe` | Addresses of the people mentioned, and whether this account is one of them |
| `quoted` | The message that this one answers |
| `album` | The `id` of the message that announced the album, if it is part of one |
| `expiresIn` | Seconds that it lasts, in chats with disappearing messages |
| `raw` | The message as it travels in the protocol |

`content.type` is one of `text`, `image`, `video`, `audio`, `document`, `sticker`, `location`, `contacts`, `poll`, `event`, `groupInvite`, `album` (how many photos and videos come next), `choice` (a button or an option of a list) or `unsupported`. TypeScript knows what each one has:

```js
client.on('message', ({ content }) => {
  switch (content.type) {
    case 'location':
      console.log(content.latitude, content.longitude)
      break
    case 'poll':
      console.log(content.question, content.options)
      break
    case 'unsupported':
      console.log(`WhatsApp calls it ${content.kind}`)
      break
  }
})
```

### People

WhatsApp is replacing phone numbers with private identifiers, called LID. Whoever has a username can hide their number, and in some groups nobody's is shown. `jid` is the address by phone number if it is known, and the private one if it is not. Either of them, or just the number, can be used wherever a person is asked for.

`phone`, `lid` and `username` are `undefined` when they are not known. To recognise somebody again, keep the `lid`: the `jid` of the same person is another one once they show or hide their number.

### Every event

| Event | |
| --- | --- |
| `message` | Somebody wrote in private or in a group |
| `edit`, `delete`, `reaction`, `pin` | Something happened to a message, which is `target` |
| `pollVote`, `eventResponse` | Somebody voted, or said whether they are coming |
| `receipt` | A message was `delivered`, `read` or `played` |
| `disappearingTimer` | Somebody changed how long the messages of a chat last |
| `undecryptable` | A message arrived that cannot be read. If another copy can be requested, it has been |
| `status` | Somebody published a status |
| `post`, `channel` | Something new in a channel, or a change in it |
| `group` | Something changed in a group. `type` says what |
| `presence` | Somebody is online, typing or recording |
| `contact`, `chat` | Changes in the contacts and chats of the account, usually made from the phone |
| `call` | Somebody calls, answers or hangs up |
| `identity` | Somebody installed WhatsApp again or changed their phone |
| `history` | An old chat |
| `connection`, `qr`, `paired`, `caughtUp`, `error` | What happens to the client. `caughtUp` means that everything that arrived while it was away has been delivered |

### Listeners

Listeners can be asynchronous. Messages arrive in order, and the next one does not wait for the listener to finish with the previous one.

If a listener fails, the rest go on and the client emits `error`. Without a listener for `error`, it is a warning of the process. In no case does it stop the process, because other sessions may live in it.

A message is confirmed to WhatsApp after its listeners have been called. If the process stops before that, the message arrives again the next time: it may arrive twice, but it is not lost.

## Sending

```js
await client.send('5215550000002', 'Good morning')
await client.send(group, 'Good morning, everybody')
await message.reply('Good morning to you too')
```

`send()` resolves with the message once WhatsApp has it. The `receipt` event tells when it is delivered and read. If the number does not have WhatsApp, it fails with `NOT_ON_WHATSAPP`.

`reply()` writes in the same chat and quotes the message. To quote one in another way, use the option `quote`.

```js
await client.send('5215550000002', {
  text: 'The menu is at https://example.com/menu',
  preview: { url: 'https://example.com/menu', title: 'Menu', description: 'Monday to Friday' }
})

await client.send(group, { text: 'It is your turn, @5215550000002', mentions: ['5215550000002'] })

await client.send('5215550000002', {
  location: { latitude: 19.4326, longitude: -99.1332, name: 'Our shop' }
})

await client.send('5215550000002', {
  contacts: [{ name: 'Luis, delivery', phone: '5215550000003' }]
})
```

### Polls and events

```js
await client.send(group, {
  poll: { question: 'What do we order?', options: ['Pizza', 'Sushi', 'Tacos'], selectable: 2 }
})

await client.send(group, {
  event: { name: 'Team dinner', startsAt: new Date('2030-05-01T20:00:00Z') }
})

client.on('pollVote', ({ options, sender, target }) => {
  console.log(`${sender.name} chose ${options.join(', ')} in ${target.id}`)
})
```

Votes are encrypted with a key that comes in the poll, so only the sessions that sent or received the poll can read them.

### Other contents

| Content | |
| --- | --- |
| `{ forward: message }` | Another message, marked as forwarded |
| `{ invite: { group, name, code, expiresAt } }` | An invitation to a group, for somebody who cannot be added |
| `{ raw }` | A message of the protocol, for what has no shortcut. Its type is `proto.Message` |

### Options

| Option | |
| --- | --- |
| `quote` | The message being answered |
| `expiresIn` | Seconds that it lasts. By default, what the chat says. With `0` it stays |
| `priority`, `idempotencyKey` | See [The sending queue](#the-sending-queue) |
| `id` | Identifier of the message, if it has to be a specific one |
| `waitForServer` | With `false`, `send()` ends as soon as the message leaves |

### Answering faster

`send()` waits until WhatsApp confirms, and that is almost all the time that it takes: a round trip over the internet. If the bot does not need that confirmation, it can go on earlier:

```js
await message.reply('Looking for it', { waitForServer: false })
```

The message does not reach the other person earlier. What changes is that the bot does not stand waiting. If something fails afterwards, it arrives as an `error` event.

Answering somebody who writes to you is just as fast the first time. The first message to a group, or to somebody who has never written, takes longer, because their keys have to be requested before. If you know who you are going to write to, ask for them in advance:

```js
await client.prepare('5215550000002')
await client.prepare(group)
```

If that person also uses WhatsApp Web, the first message may appear there a moment later than on their phone.

## Files

A file can be a path, an address, the bytes themselves or anything that gives them little by little, such as a stream.

```js
import { createReadStream } from 'node:fs'

await client.send('5215550000002', { image: { path: 'photo.jpg' }, caption: 'It has arrived' })
await client.send('5215550000002', { video: { path: 'video.mp4' }, gif: true })
await client.send('5215550000002', { audio: { path: 'voice.ogg' }, voice: true })
await client.send('5215550000002', { sticker: { path: 'sticker.webp' } })
await client.send('5215550000002', {
  document: createReadStream('invoice.pdf'),
  fileName: 'Invoice 1024.pdf',
  mimeType: 'application/pdf'
})
```

They are encrypted and uploaded in pieces, so a file never has to fit in memory. Dimensions, duration and type are read from the file if its format is known. A text alone is never taken as a path, because it could have been written by somebody else to make a bot send its own files.

To send several photos and videos together:

```js
await client.sendAlbum('5215550000002', [
  { image: { path: 'photo.jpg' }, caption: 'This is how it looks' },
  { image: { path: 'avatar.jpg' } }
])
```

`message.replyAlbum()` does the same as an answer. Everything is uploaded before anything is sent: the album arrives whole or not at all.

### Stickers and thumbnails

Files are sent as they are: a sticker has to be WebP of 512 by 512 pixels, and a voice message, Ogg with Opus. With a `converter` there is no need to prepare them.

```sh
npm install sharp
```

```js
import { Client } from 'argotic'
import { sharpConverter } from 'argotic/converter'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  converter: sharpConverter()
})
```

From then on any image or GIF can be a sticker, and photos carry the small image that WhatsApp shows until they are downloaded:

```js
client.on('message', async message => {
  if (message.content.type !== 'image' || message.text !== '!sticker') return
  const image = await message.download()
  await message.reply({ sticker: image, pack: 'My bot', author: 'Soblend' })
})
```

| Option of a sticker | |
| --- | --- |
| `pack`, `author`, `emojis` | What is shown when it is touched. Also without a `converter`, if it is already WebP |
| `fit` | `contain` shows the whole image, and is the usual one. `cover` crops it to fill the square |
| `shape` | `square`, `rounded` or `circle` |

Videos and audio also need [FFmpeg](https://ffmpeg.org/download.html): `sharpConverter({ ffmpeg: 'ffmpeg' })`. With it there are stickers of up to 6 seconds from a video, thumbnails of videos, and `voice: true` accepts an MP3.

The thumbnail can also be given in `thumbnail`: a JPEG of about 100 pixels.

### The same file many times

Argotic remembers for two days what it has uploaded. If you send the same file again, to the same chat or to another one, it is not uploaded again, and it leaves almost as fast as a text. If the file changes, it notices.

What can only be seen once and what goes to a channel are always uploaded, and so is what comes from an address or a stream if it is larger than 4 MB. For images it is 32 MB.

To have it ready before it is needed, or to use it after a restart too, upload it yourself and keep what you get:

```js
const menu = await client.media.upload('document', { path: 'invoice.pdf' })

for (const customer of ['5215550000002', '5215550000003']) {
  await client.send(customer, { document: menu, caption: 'The menu of this week' })
}
```

A text that is sent while a file is still being uploaded may arrive before it. To keep the order, wait for the first `send()`.

### Receiving files

```js
import { mkdir } from 'node:fs/promises'

await mkdir('received', { recursive: true })

client.on('message', async message => {
  if (message.content.type !== 'image') return
  // Whoever writes a message chooses its id, so it is not safe as a path.
  await message.downloadTo(`received/${encodeURIComponent(message.id)}.jpg`)
})
```

`download()` returns the file in memory, `downloadTo(path)` saves it and `stream()` returns a stream. All of them check that what arrives is what was sent. If a download is interrupted, it continues where it was.

`content.file` has everything needed to download the file later. It can be stored as JSON and given to `client.media.download`. WhatsApp deletes files after some weeks: `message.download()` then asks the phone to upload it again, and `client.media.download` fails with a `MediaError` whose `reason` is `expired`.

All of these methods accept `{ signal }`, to interrupt them with an `AbortSignal`.

## Acting on messages

```js
const sent = await client.send('5215550000002', 'Your order will arrive at 8')

await sent.edit('Your order will arrive at 9')
await sent.react('👍')
await sent.pin()
await sent.unpin()
await sent.delete()
```

| Method | |
| --- | --- |
| `react(emoji)` | An empty string removes the reaction |
| `edit(text)` | Only for messages of this account, during about 15 minutes |
| `delete()` | For everyone. In a group, administrators can delete the messages of others |
| `pin(seconds)`, `unpin()` | For a day, unless another time is given |
| `vote(options)` | In a poll. An empty list withdraws the vote |
| `answerEvent('going', guests)` | `going`, `maybe` or `notGoing` |
| `markRead()`, `markPlayed()` | Others see it if both accounts allow it in their privacy settings |

`client` has the same methods. They receive the message, or a reference to it, which can be stored to act on the message another day:

```js
const reference = {
  id: message.id,
  chat: message.chat,
  fromMe: message.fromMe,
  sender: { jid: message.sender.jid }
}

await client.react(reference, '👍')
```

## The sending queue

Everything that is sent goes through a queue. If there is no connection, messages wait until it returns. If the connection is lost before WhatsApp confirms a message, or WhatsApp says that it is busy, the message is sent again with the same identifier, so whoever receives it sees it once.

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({
  store: sqliteStore('bot.db'),
  queue: { rate: { messages: 20, seconds: 60 } }
})
```

| Option | By default | |
| --- | --- | --- |
| `rate` | No limit | Messages that can leave in some time. They can leave together, and from there on they are spread over that time |
| `concurrency` | `64` | Messages that can be waiting for the answer of WhatsApp at once |
| `capacity` | `10000` | Messages that can be waiting for their turn. Beyond that, `send()` fails with `QUEUE_FULL` |
| `retries` | `5` | Times that a message is sent again |

Each session has its own queue. Two options of `send()` belong to it:

```js
await client.send('5215550000002', 'Your code is 4821', { priority: 'high' })
await client.send('5215550000003', 'New products every Monday', { priority: 'low' })

await client.send('5215550000002', 'Order 1024 is on its way', { idempotencyKey: 'sent-1024' })
```

With `idempotencyKey`, a message that is sent again with the same key in the same chat has the same identifier, also in another process. A bot that restarts in the middle of a list can send the whole list again, and nobody receives anything twice.

## Groups and communities

```js
const { jid } = await client.groups.create('Order 1024', ['5215550000002'])

for (const { person, error, invite } of await client.groups.add(jid, ['5215550000003'])) {
  if (!error) continue
  console.log(`${person.phone ?? person.username} could not be added: ${error}`, invite?.code)
}

await client.groups.promote(jid, ['5215550000002'])
await client.groups.update(jid, { description: 'Questions about your order', onlyAdminsEdit: true })
console.log(await client.groups.inviteLink(jid))
```

| Method of `client.groups` | |
| --- | --- |
| `get`, `list` | Details and members of a group, or of all of them |
| `update` | `subject`, `description`, `onlyAdminsSend`, `onlyAdminsEdit`, `onlyAdminsAdd`, `approveMembers` and `expiresIn` |
| `add`, `remove`, `promote`, `demote` | Return what happened with each person. With the error 403, their privacy settings do not allow it, and `invite` is an invitation that can be sent to them |
| `inviteLink`, `revokeInviteLink`, `preview`, `join` | Links to join |
| `acceptInvite` | An invitation that arrived in a message |
| `requests`, `approve`, `reject` | People waiting to join |
| `isAdmin` | Whether somebody is an administrator of the group. Without saying who, this account |
| `leave` | |

The picture is changed with `client.profile.setPicture(jpeg, group)`. The changes that others make arrive as `group` events:

```js
client.on('group', async change => {
  if (change.type !== 'added') return
  const mentions = change.members.map(({ jid }) => jid)
  const names = mentions.map(jid => `@${jid.split('@')[0]}`).join(' ')
  await client.send(change.group, { text: `Welcome, ${names}`, mentions })
})
```

A community is a group of groups. WhatsApp creates its group of announcements, and the rest are created in it or added to it:

```js
const { jid } = await client.communities.create('Neighbours')

await client.groups.create('Garden', ['5215550000002'], { community: jid })
console.log(await client.communities.groups(jid))
```

## Channels and statuses

```js
await client.channels.acceptTerms()
const { jid, link } = await client.channels.create('Shop news', { description: 'Every Monday' })

await client.send(jid, 'This week we open on Sunday too')
console.log(`Follow it in ${link}`)
```

`acceptTerms()` accepts the terms of WhatsApp for channels, which is only needed the first time.

| Method of `client.channels` | |
| --- | --- |
| `get`, `list` | By address or by link, and the ones that the account follows or manages |
| `follow`, `unfollow`, `mute`, `unmute` | |
| `posts` | The last posts, from the oldest to the newest |
| `watch` | Asks for `channel` events with how views and reactions change |
| `update`, `delete`, `transfer` | |
| `followers`, `inviteAdmin`, `revokeAdminInvite`, `acceptAdminInvite`, `demote` | |

A status is published for 24 hours. WhatsApp does not know who should see it, so the first time the recipients are needed. After that it goes to the same people, unless others are given:

```js
await client.statuses.send(
  { text: 'New opening hours', background: '#128C7E' },
  { recipients: ['5215550000002', '5215550000003'] }
)
```

## The account

```js
import { readFile } from 'node:fs/promises'

await client.profile.setName('My shop')
await client.profile.setAbout('Monday to Friday, from 9 to 18')
await client.profile.setPicture(await readFile('avatar.jpg'))

await client.privacy.update({ lastSeen: 'contacts', readReceipts: false })
await client.blocklist.add('5215550000004')

const [result] = await client.contacts.lookup(['5215550000002'])
console.log(result.person ? 'It has WhatsApp' : 'It does not have WhatsApp')

await client.presence.typing('5215550000002')
await client.chats.mute(group, 8 * 3600)
```

| Property | |
| --- | --- |
| `profile` | Name, text and picture of the account, and pictures of others |
| `privacy` | Who sees what, and for how long messages last in new chats |
| `blocklist` | People who cannot write or call |
| `contacts` | Which numbers have WhatsApp, what people and businesses show about themselves, and the names that this account gives them |
| `presence` | Appear online, typing or recording. `subscribe(person)` asks for the `presence` events of somebody |
| `chats` | Mute, pin, archive, mark, clear or delete chats, and star messages. It is seen on every device of the account |

Calls can be rejected:

```js
client.on('call', async call => {
  if (call.state !== 'ringing') return
  await call.reject()
  await client.send(call.caller.jid, 'We only answer messages')
})
```

## History

With the option `history`, the phone sends the old chats when the client is linked. Each one is an event:

```js
import { Client } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const client = new Client({ store: sqliteStore('archive.db'), history: 'recent' })

client.on('history', async ({ chat, messages, progress }) => {
  console.log(`${progress} %: ${messages.length} messages of ${chat}`)
})
```

The next chat waits until the listeners finish with this one, so the history never has to fit in memory. If the process stops, what was left arrives the next time.

`client.history.before(message, count)` asks the phone for the messages of a chat that came before one. They can be fewer than `count`, and when there is none, there are no more:

```js
let oldest = message
let earlier
while ((earlier = await client.history.before(oldest, 50)).length > 0) {
  console.log(`${earlier.length} messages before ${oldest.timestamp.toISOString()}`)
  oldest = earlier[0]
}
```

They are always from before the client was linked, because the phone does not send again what the client has already received. The phone answers while WhatsApp is open on it, and if it still has the message that it is given. If there is no answer in a minute, the call fails with `QUERY_TIMEOUT`, and what the phone sends later arrives with the `history` event.

## Middleware, plugins and commands

A middleware runs with each `message` before the listeners. If it does not call `next()`, the message goes no further. `next()` resolves when everything that follows has finished.

```js
client.use(async ({ message }, next) => {
  if (message.fromMe) return
  const startedAt = performance.now()
  await next()
  console.log(`${message.id}: ${(performance.now() - startedAt).toFixed(1)} ms`)
})
```

A bot that comes back after a while receives at once everything that was written to it meanwhile. With this, it only answers what is recent:

```js
client.use(async ({ message }, next) => {
  const minutes = (Date.now() - message.timestamp.getTime()) / 60_000
  if (minutes < 10) await next()
})
```

`state` passes data to the ones that follow. In TypeScript, its properties are declared once:

```ts
import type { Client } from 'argotic'

declare module 'argotic' {
  interface ContextState {
    language?: 'en' | 'es'
  }
}

export function detectLanguage(client: Client): void {
  client.use(({ message, state }, next) => {
    state.language = message.sender.phone?.startsWith('52') ? 'es' : 'en'
    return next()
  })
}
```

A plugin is a name and a function that prepares a client. `connect()` waits for it, and fails with `PLUGIN_FAILED` if it does:

```js
client.install({
  name: 'read-receipts',
  setup(client) {
    client.on('message', message => message.markRead())
  }
})
```

`CommandRouter` is a middleware that calls a function for each command. What goes between quotes is a single argument. The messages with a command do not reach the listeners, and the rest do.

```js
import { CommandRouter } from 'argotic'

const router = new CommandRouter(['!', '/'])

router.command(
  'remind',
  async ({ args: [minutes, text], message }) => {
    setTimeout(() => message.reply(text), Number(minutes) * 60_000)
    await message.reply(`I will remind you in ${minutes} minutes`)
  },
  { aliases: ['r'], usage: '<minutes> <text>', description: 'Tells you later' }
)

router.command('help', ({ message }) => message.reply(router.help()))

client.use(router.middleware)
```

A command can say where it works and for whom:

```js
import { CommandRouter } from 'argotic'

const router = new CommandRouter({
  prefix: '!',
  async onRefused({ message }, refusal) {
    if (refusal.reason === 'cooldown') await message.reply(`Wait ${refusal.seconds} seconds`)
    if (refusal.reason === 'adminsOnly') await message.reply('Only for administrators')
  }
})

router.command(
  'kick',
  ({ client, message }) => client.groups.remove(message.chat, message.mentions),
  { adminsOnly: true, needsAdmin: true, usage: '@person' }
)
router.command('dice', ({ message }) => message.reply(String(1 + Math.floor(Math.random() * 6))), {
  cooldown: 10
})

client.use(router.middleware)
```

| Option of a command | |
| --- | --- |
| `groupsOnly`, `privateOnly` | Only in groups, or only in private |
| `adminsOnly` | Only for the administrators of the group |
| `needsAdmin` | Only where the bot is an administrator |
| `allow` | Numbers that can use it, or a function that decides |
| `cooldown` | Seconds that each person waits to repeat it |
| `aliases`, `usage`, `description` | Other names, and what `router.help()` shows |

Without `onRefused`, the bot does not answer to those who cannot use a command.

## Many sessions

`SessionManager` has one client for each session, all of them in the same store. They share nothing else: each one has its own connection, its own keys and its own queue, and what fails in one does not affect the rest.

```js
import { SessionManager } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const sessions = new SessionManager({
  store: sqliteStore('sessions.db'),
  setup(client) {
    client.on('message', ({ text }) => console.log(`${client.name}: ${text}`))
    client.on('error', error => console.error(client.name, error))
  }
})

await sessions.start()
console.log(`${sessions.size} sessions`)
```

| Method | |
| --- | --- |
| `start()` | Connects every session of the store, 10 at a time unless `concurrency` says otherwise |
| `open(name)` | The client of a session, which can be a new one. It has to be connected |
| `get(name)` | The client, if it is open |
| `close(name)`, `closeAll()` | |

`for (const client of sessions)` goes through all of them.

## Errors

Every error is an `ArgoticError`. `code` says what happened, and does not change between versions. `cause` has the original error, if there is one.

```js
import { ArgoticError } from 'argotic'

try {
  await client.send('5215559999999', 'Hello')
} catch (error) {
  if (error instanceof ArgoticError && error.code === 'NOT_ON_WHATSAPP') {
    console.log('That number does not have WhatsApp')
  } else throw error
}
```

| Code | |
| --- | --- |
| `INVALID_ARGUMENT` | What was given to a method or an option is not valid |
| `NOT_PAIRED` | The client is not linked |
| `PAIRING_FAILED` | Nobody scanned the code in time, or it was not accepted |
| `CONNECTION_FAILED`, `CONNECTION_TIMEOUT`, `HANDSHAKE_FAILED` | There was no way to connect. They are the reason of an attempt, and the client tries again |
| `CONNECTION_CLOSED` | The client is closed, `connect()` has not been called, or the connection was lost before WhatsApp confirmed a change |
| `LOGGED_OUT` | The phone unlinked this client. Its session has been deleted |
| `SESSION_REPLACED` | Another process is using the same session |
| `BANNED` | WhatsApp does not let the account connect. It is a `BannedError`, with `expiresAt` if it is temporary |
| `CLIENT_OUTDATED` | WhatsApp does not accept any version that this library knows |
| `NOT_ON_WHATSAPP` | The number does not have WhatsApp |
| `SEND_FAILED` | WhatsApp rejected the message, or it cannot be sent |
| `QUEUE_FULL` | There are too many messages waiting |
| `QUERY_FAILED` | WhatsApp answered with an error. It is a `QueryError`, with `status` and, if WhatsApp says it, `retryAfterMs` |
| `QUERY_TIMEOUT` | WhatsApp did not answer in time |
| `DECRYPT_FAILED` | A message could not be decrypted. It is a `DecryptError`, with `reason` |
| `DECODE_FAILED` | Something arrived that could not be understood |
| `MEDIA_FAILED` | A file could not be sent or received. It is a `MediaError`, with `reason`: `corrupt`, `expired`, `rejected` or `unreachable` |
| `APP_STATE_FAILED` | The settings of the chats could not be synchronized |
| `PLUGIN_FAILED` | A plugin failed while it was being installed |
| `STORE_FAILED` | The store failed. While that lasts, nothing is confirmed to WhatsApp |

Errors never contain keys or the text of messages.

## Metrics and traces

`Metrics` counts and measures what every client of the process does. Create it before the clients.

```js
import { Metrics } from 'argotic'

const metrics = new Metrics()

setInterval(() => {
  const { processing, sending, sessions } = metrics.snapshot()
  console.log(Object.keys(sessions).length, processing.p99, sending.p99)
}, 60_000).unref()
```

`snapshot()` has the messages received, sent and failed by each session, its reconnections and its errors, and how long it takes to process a message, to send it and to get an answer from WhatsApp. `toPrometheus()` returns the same as text for Prometheus.

For anything else, the library publishes what it does in `node:diagnostics_channel`. While nobody listens, it measures nothing.

| Channel | |
| --- | --- |
| `argotic.event` | Each event, before it reaches the listeners (`EventTrace`) |
| `argotic.stanza` | Each thing that was received, and how long it took to process (`StanzaTrace`) |
| `argotic.send` | Tracing channel with each message that is sent (`SendTrace`) |
| `argotic.query` | Tracing channel with each question to WhatsApp (`QueryTrace`) |

```ts
import { subscribe } from 'node:diagnostics_channel'
import type { StanzaTrace } from 'argotic'

subscribe('argotic.stanza', trace => {
  const { durationMs, session, tag } = trace as StanzaTrace
  if (durationMs > 50) console.warn(`${session} spent ${durationMs} ms in a <${tag}>`)
})
```

## Testing

`MockServer` is a WhatsApp that lives inside the process. The client connects to it with the option `server`, and does the same as with the real one: handshake, encryption, receipts and retries.

```js
import { Client, memoryStore } from 'argotic'
import { MockServer } from 'argotic/testing'

const server = await MockServer.start()
const shop = server.phone('5215550000001', { name: 'My shop' })
const ana = server.phone('5215550000002', { name: 'Ana' })

const client = new Client({ store: memoryStore(), server })
client.once('qr', ({ text }) => shop.scan(text))
await client.connect()

const family = server.group('Family', [ana, shop])
client.on('message', message => message.react('👍'))
await ana.send(family, 'Hello')
console.log((await ana.next('reaction')).emoji)

server.disconnectAll()
await client.send('5215550000002', 'The connection was lost, and here I am')
console.log((await ana.next('message')).text)

await client.close()
await server.stop()
```

| | |
| --- | --- |
| `server.phone(number, { name, username })` | A person with a phone. The first time, it is created. With a username, the others do not see the number |
| `phone.scan(qr)`, `phone.enterCode(code)`, `phone.unlinkDevices()` | What is done in *Linked devices* |
| `phone.send(chat, content)` | With the same contents as `client.send`. Also `react`, `edit`, `delete`, `vote`, `answerEvent`, `markRead` and `call` |
| `phone.next(event)` | The next `message`, `reaction`, `receipt`… that the phone receives. The ones that have already arrived count too |
| `phone.presence`, `phone.chats`, `phone.contacts` | The same as in the client |
| `server.group(subject, members)` | A group, whose first member is the owner. It has `add`, `remove`, `promote`, `rename`… |
| `server.channel(name, owner)` | A channel |
| `server.disconnectAll()` | Cuts every connection, as if the network went down for a moment |
| `server.expireFiles()` | Deletes the files, as WhatsApp does after some weeks |

## Moving from Baileys

`importBaileysSession` copies a session that was linked with Baileys. It receives the `state` that any store of Baileys gives, so it also works with your own.

```js
import { importBaileysSession } from 'argotic/migrate/baileys'
import { sqliteStore } from 'argotic/store/sqlite'
import { useMultiFileAuthState } from 'baileys'

const { state } = await useMultiFileAuthState('auth_info_baileys')
await importBaileysSession(state, { store: sqliteStore('bot.db'), session: 'main' })
```

Baileys has to be stopped before, and must not use the session again. The conversations are not copied, because each side starts them again by itself: the first message of each contact may arrive a moment later, while their phone sends it again.

## What has no method

`client.query` sends any question to WhatsApp and returns its answer. `node`, `childrenOf`, `findChild`, `bytesOf` and `textOf` help to write the first and read the second.

```js
import { childrenOf } from 'argotic'

const answer = await client.query({ xmlns: 'blocklist', type: 'get' })
console.log(childrenOf(childrenOf(answer)[0]).map(({ attrs }) => attrs.jid))
```

`message.raw` is the message of the protocol, and `{ raw }` sends one.

## What is missing

- **Encryption**: the post-quantum versions of the connection and of the chats.
- **Messages**: broadcast lists, scheduled messages, and the ones of the assistants of Meta, which are encrypted in another way. Changes to a poll that was already sent. The proof that WhatsApp uses to check a message that somebody reports.
- **Files**: The duration of AAC, AMR, FLAC and WebM files is not known, so it has to be given in `seconds`.
- **Groups**: a status published in a group arrives as one more message of the group. The picture of a community cannot be changed.
- **Account**: choosing a username, or finding somebody by theirs. Labels of business accounts, and linking with a passkey.
- **History**: statuses, calls, former members of a group, and the reactions and votes that old messages had.
- **Calls**: they can only be rejected.
