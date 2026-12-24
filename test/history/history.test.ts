import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { deflateSync } from 'node:zlib'
import type { BinaryNode } from '../../src/binary/node.ts'
import { Remainder } from '../../src/messages/traits.ts'
import { HistorySync, encode, type proto } from '../../src/proto/index.ts'
import { memoryStore } from '../../src/store/memory.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import { restartBot, startBot, type Bot } from '../support/messages.ts'
import { startServer, until } from '../support/session.ts'
import { slowStore } from '../support/store.ts'

const POLL = { question: '¿Cuándo?', options: ['hoy', 'mañana'], selectable: 1 }

const messagesOf = ({ past }: Bot, chat: string) =>
  past.filter(part => part.chat === chat).flatMap(({ messages }) => messages)

/** The history that is stored because it has not been read yet. */
const unread = async ({ session }: Bot) => (await session.storage.list('history')).size

/** Collects the receipts that a phone gets for each part of the history. */
function watchReceipts(phone: MockPhone): BinaryNode[] {
  const seen: BinaryNode[] = []
  const { deliver } = phone
  phone.deliver = stanza => {
    if (stanza.attrs.type === 'hist_sync') seen.push(stanza)
    deliver.call(phone, stanza)
  }
  return seen
}

/** Sends messages one by one, waiting until the phone has each of them. */
async function tell(phone: MockPhone, from: MockPhone, ...texts: string[]): Promise<void> {
  for (const text of texts) {
    await from.send(phone, text)
    await phone.next('message')
  }
}

const numbers = (count: number) => Array.from({ length: count }, (_, index) => String(index))

/** Answers what a client asks its phone with these parts of a chat, in turns, and keeps what it asked. */
function answerWith(context: TestContext, bot: Bot, ...parts: proto.Conversation[]) {
  const questions: proto.Message.PeerDataOperationRequestMessage.HistorySyncOnDemandRequest[] = []
  const answer = ({ protocolMessage }: proto.Message, id: string) => {
    const wanted = protocolMessage!.peerDataOperationRequestMessage!.historySyncOnDemandRequest!
    const history = encode(HistorySync, { syncType: 6, conversations: [parts[questions.length]] })
    questions.push(wanted)
    const notice = { initialHistBootstrapInlinePayload: deflateSync(history) }
    bot.history.receive({ ...notice, peerDataRequestSessionId: id }, id)
    return Promise.resolve()
  }
  context.mock.method(bot.messenger.outbox, 'sendToPhone', answer)
  return questions
}

for (const [kind, createStore] of [
  ['memory', memoryStore],
  ['slow', () => slowStore(memoryStore())]
] as const) {
  test(`a client that is linked receives the previous messages, with a ${kind} store`, async context => {
    const server = await startServer(context)
    const phone = server.phone('5215550001', { name: 'Tienda' })
    const ana = server.phone('5215550002', { name: 'Ana' })
    const group = server.group('Team', [phone, ana])
    await tell(phone, ana, ...numbers(25))
    await phone.send(ana, 'respuesta')
    await tell(phone, ana, 'una más')
    await ana.send(phone, 'y otra', { quote: await phone.send(ana, 'dime') })
    await phone.next('message')
    const poll = await ana.send(group, { poll: POLL })
    await phone.next('message')
    const receipts = watchReceipts(phone)
    const bot = await startBot(context, server, phone, { store: createStore() })
    await until(() => receipts.length === 3)

    const [first] = bot.past.filter(({ chat }) => chat === ana.jid)
    assert.deepEqual(
      first.messages.map(({ text }) => text),
      ['19', '20', '21', '22', '23', '24', 'respuesta', 'una más', 'dime', 'y otra']
    )
    assert.deepEqual([first.name, first.unreadCount, first.progress], [undefined, 1, 50])
    assert.equal(messagesOf(bot, ana.jid).length, 29)
    const [answer] = first.messages.slice(-1)
    assert.equal(answer.quoted?.text, 'dime')
    assert.equal(answer.quoted.fromMe, true)
    assert.deepEqual(
      { ...answer.sender },
      { jid: ana.jid, phone: ana.number, lid: ana.lid, username: undefined, name: 'Ana' }
    )
    const past = bot.past.find(({ chat }) => chat === group.jid)
    assert.equal(past?.name, 'Team')
    assert.deepEqual(past.messages[0].content, { type: 'poll', ...POLL })
    assert.equal(bot.events.message, undefined, 'old messages are not news')

    // The secrets of old messages arrive too, so what others add to them can be read.
    await ana.vote(poll, ['hoy'])
    const vote = await bot.event('pollVote')
    assert.deepEqual([vote.target.id, vote.options], [poll.id, ['hoy']])
    await past.messages[0].vote(['mañana'])
    assert.deepEqual((await ana.next('pollVote')).options, ['mañana'])
    await answer.react('👍')
    assert.equal((await ana.next('reaction')).target.id, answer.id)
    assert.deepEqual(bot.errors, [])
  })
}

test('learns from the history even if the application does not want it', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await phone.send(ana, 'desaparece', { expiresIn: 86_400 })
  await phone.send(ana, { poll: POLL })
  await ana.next('message')
  const poll = await ana.next('message')
  const receipts = watchReceipts(phone)
  const bot = await startBot(context, server, phone, {}, { history: false })
  await until(() => receipts.length === 2)

  await ana.vote(poll, ['mañana'])
  assert.deepEqual((await bot.event('pollVote')).options, ['mañana'])
  assert.deepEqual([bot.past, bot.errors], [[], []])
})

test('asks the phone for the messages before one', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await tell(phone, ana, ...numbers(8))
  const bot = await startBot(context, server, phone, {}, { history: false })
  await ana.send(phone, 'ahora')
  const now = await bot.event('message')

  const earlier = await bot.history.before(now, 3)
  assert.deepEqual(
    earlier.map(({ text }) => text),
    ['5', '6', '7']
  )
  const [oldest] = earlier
  const texts = (await bot.history.before(oldest)).map(({ text }) => text)
  assert.deepEqual(texts, ['0', '1', '2', '3', '4'])
  assert.deepEqual(await bot.history.before((await bot.history.before(oldest))[0]), [])
  assert.deepEqual(bot.errors, [])
})

test('goes back to before it was linked, whatever it has received since then', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await tell(phone, ana, ...numbers(8))
  const bot = await startBot(context, server, phone, {}, { history: false })
  for (const text of ['ya', 'está', 'vinculado']) await ana.send(phone, text)
  const last = await bot.event('message', 2)
  for (const [count, expected] of [
    [2, ['6', '7']],
    [4, ['6', '7']],
    [50, numbers(8)]
  ] as const) {
    const earlier = await bot.history.before(last, count)
    assert.deepEqual(
      earlier.map(({ text }) => text),
      expected
    )
  }
  assert.deepEqual(bot.errors, [])
})

test('goes on past a stretch with nothing but notices', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  await ana.send(phone, 'hola')
  const message = await bot.event('message')
  const entry = (id: string, rest: proto.WebMessageInfo) => ({
    message: { key: { remoteJid: ana.jid, fromMe: false, id }, messageTimestamp: 1000, ...rest }
  })
  const questions = answerWith(
    context,
    bot,
    {
      id: ana.jid,
      messages: [entry('B', { messageStubType: 27 }), entry('A', { messageStubType: 27 })],
      endOfHistoryTransferType: Remainder.More
    },
    {
      id: ana.jid,
      messages: [entry('9', { message: { conversation: 'antiguo' } })],
      endOfHistoryTransferType: Remainder.Nothing
    }
  )
  const earlier = await bot.history.before(message, 2)
  assert.deepEqual(
    earlier.map(({ text }) => text),
    ['antiguo']
  )
  assert.deepEqual(
    questions.map(({ oldestMsgId, oldestMsgTimestampMs }) => [oldestMsgId, oldestMsgTimestampMs]),
    [
      [message.id, message.timestamp.getTime()],
      ['A', 1_000_000]
    ]
  )
})

test('does not go round in circles when the phone keeps the rest for itself', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  const bot = await startBot(context, server, phone)
  await ana.send(phone, 'hola')
  const message = await bot.event('message')
  const newer = {
    key: { remoteJid: ana.jid, fromMe: false, id: 'A' },
    message: { conversation: 'posterior' },
    messageTimestamp: message.timestamp.getTime() / 1000 + 60
  }
  const questions = answerWith(
    context,
    bot,
    { id: ana.jid, endOfHistoryTransferType: Remainder.Withheld },
    { id: ana.jid, messages: [{ message: newer }], endOfHistoryTransferType: Remainder.More }
  )
  assert.deepEqual(await bot.history.before(message), [])
  assert.equal(questions.length, 2)
})

test('announces what the phone sends too late as part of the history', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await tell(phone, ana, 'antes')
  const receipts = watchReceipts(phone)
  const bot = await startBot(context, server, phone)
  await until(() => receipts.length === 2)
  await ana.send(phone, 'ahora')
  const message = await bot.event('message')
  const { deliver } = phone
  const held: BinaryNode[] = []
  context.mock.timers.enable({ apis: ['setTimeout'] })
  phone.deliver = stanza => {
    held.push(stanza)
    context.mock.timers.tick(60_000)
  }
  await assert.rejects(bot.history.before(message), { code: 'QUERY_TIMEOUT' })
  context.mock.timers.reset()
  phone.deliver = deliver
  bot.past.length = 0
  for (const stanza of held) phone.deliver(stanza)
  await until(() => receipts.length === 3)

  assert.deepEqual(
    bot.past.map(({ chat, messages }) => [chat, messages.map(({ text }) => text)]),
    [[ana.jid, ['antes']]]
  )
  assert.deepEqual(bot.errors, [])
})

test('does not wait for ever for a phone that is turned off', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const receipts = watchReceipts(phone)
  const bot = await startBot(context, server, phone)
  await server.phone('5215550002').send(phone, 'hola')
  const message = await bot.event('message')
  await until(() => receipts.length === 2)
  context.mock.timers.enable({ apis: ['setTimeout'] })
  phone.deliver = () => context.mock.timers.tick(60_000)
  await assert.rejects(bot.history.before(message), { code: 'QUERY_TIMEOUT' })
  context.mock.timers.reset()
})

test('goes on with the history after a restart in the middle', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await tell(phone, ana, 'hola')
  const store = memoryStore()
  const receipts = watchReceipts(phone)
  // The first process never finishes with the first chat.
  const first = await startBot(
    context,
    server,
    phone,
    { store },
    { history: () => new Promise(() => undefined) }
  )
  await until(() => first.past.length === 1)
  while ((await unread(first)) < 2) await new Promise(resolve => setTimeout(resolve, 2))
  await first.session.stop()
  assert.equal(receipts.length, 0)

  const second = await restartBot(context, server, phone, { store })
  await until(() => receipts.length === 2)
  assert.deepEqual(
    messagesOf(second, ana.jid).map(({ text }) => text),
    ['hola']
  )
  assert.equal(await unread(second), 0)
})

test('tries again on the next connection if the file could not be downloaded', async context => {
  const server = await startServer(context)
  const phone = server.phone('5215550001')
  const ana = server.phone('5215550002')
  await tell(phone, ana, ...numbers(12))
  const receipts = watchReceipts(phone)
  const bot = await startBot(context, server, phone)
  await until(() => receipts.length === 3)
  assert.equal(messagesOf(bot, ana.jid).length, 12)

  const lost = { directPath: '/v/lost', mediaKey: Buffer.alloc(32), fileLength: 10 }
  bot.history.receive({ syncType: 3, ...lost }, 'EXPIRED')
  await until(() => bot.errors.length === 1)
  assert.equal(bot.errors[0].code, 'MEDIA_FAILED')
  assert.equal(await unread(bot), 0, 'the phone sends it again if it was not confirmed')

  const { media } = bot
  const { download } = media
  media.download = () => bot.session.ask({ xmlns: 'w:m', type: 'set' }).then(() => Buffer.alloc(0))
  bot.history.receive({ syncType: 3, ...lost }, 'OFFLINE')
  await bot.session.stop()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await unread(bot), 1)
  media.download = download
  await bot.session.start()
  await until(() => bot.errors.length === 2)
  assert.equal(await unread(bot), 0)
})
