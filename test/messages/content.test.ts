import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WireNames } from '../../src/messages/addressing.ts'
import { compose } from '../../src/messages/compose.ts'
import type { OutgoingContent, SendOptions } from '../../src/messages/outgoing.ts'
import type { MessageContent } from '../../src/messages/content.ts'
import { pad, unpad } from '../../src/messages/padding.ts'
import { parseMessage } from '../../src/messages/parse.ts'
import { withContext } from '../../src/messages/structure.ts'
import { traitsOf } from '../../src/messages/traits.ts'
import { Message, decode, encode, type proto } from '../../src/proto/index.ts'
import { AddressBook } from '../../src/session/addresses.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { SessionStore } from '../../src/store/session-store.ts'

const CHAT = '5215550002@s.whatsapp.net'

const addresses = new AddressBook(new SessionStore(memoryStore(), 's', { onError: assert.fail }))
const names = new WireNames(addresses)

function composeFor(content: OutgoingContent, options: SendOptions = {}): proto.Message {
  return compose(content, { names, chat: CHAT, options })
}

/** What the receiver understands after the message travels. */
function travel(content: OutgoingContent): MessageContent {
  return parseMessage(decode(Message, encode(Message, composeFor(content)))).content
}

test('what is composed is read back the same', () => {
  assert.deepEqual(travel('hola'), { type: 'text', text: 'hola', link: undefined })
  const link = { url: 'https://example.com', title: 'Título', description: 'Más' }
  const text = 'mira https://example.com'
  assert.deepEqual(travel({ text, preview: link }), { type: 'text', text, link })

  const place = { latitude: 19.43, longitude: -99.13, name: 'Zócalo', address: 'Centro' }
  assert.deepEqual(travel({ location: place }), { type: 'location', ...place, live: false })

  const cards = travel({
    contacts: [
      { name: 'Ana; López', phone: '+52 1 555 0002', organization: 'Soblend' },
      { name: 'Leo', phone: '5215550003' }
    ]
  })
  assert.ok(cards.type === 'contacts')
  assert.deepEqual(
    cards.contacts.map(({ name, phones }) => ({ name, phones })),
    [
      { name: 'Ana; López', phones: ['5215550002'] },
      { name: 'Leo', phones: ['5215550003'] }
    ]
  )
  assert.match(cards.contacts[0].vcard, /^FN:Ana\\; López$/m)
  assert.match(cards.contacts[0].vcard, /^ORG:Soblend;$/m)

  const poll = { question: '¿?', options: ['a', 'b', 'c'], selectable: 2 }
  assert.deepEqual(travel({ poll }), { type: 'poll', ...poll })

  const event = {
    name: 'Cena',
    description: undefined,
    startsAt: new Date(1_800_000_000_000),
    endsAt: new Date(1_800_003_600_000),
    location: { latitude: 1, longitude: 2, name: 'Casa' }
  }
  assert.deepEqual(travel({ event }), {
    type: 'event',
    ...event,
    joinLink: undefined,
    cancelled: false
  })

  const invite = {
    group: '120@g.us',
    name: 'Team',
    code: 'abc',
    expiresAt: new Date(1_800_000_000_000),
    caption: 'entra'
  }
  assert.deepEqual(travel({ invite }), { type: 'groupInvite', ...invite })
})

test('rejects what WhatsApp would not accept', () => {
  const invalid: OutgoingContent[] = [
    { poll: { question: '¿?', options: ['solo una'] } },
    { poll: { question: '¿?', options: ['a', 'a'] } },
    { poll: { question: '¿?', options: ['a', 'b'], selectable: 3 } },
    { poll: { question: '¿?', options: Array.from({ length: 13 }, (_, index) => `${index}`) } },
    { contacts: [] },
    { contacts: [{ name: 'Ana', phone: 'x' }] },
    {} as OutgoingContent
  ]
  for (const content of invalid) {
    assert.throws(() => composeFor(content), { code: 'INVALID_ARGUMENT' })
  }
})

test('names people as the chat does', () => {
  addresses.learn('5215550001@s.whatsapp.net', '91@lid')
  names.learn('1@g.us', 'pn')
  names.learn('2@g.us', 'lid')
  names.learn('2@g.us', 'something new')
  const mention = { text: '@5215550001 y @91', mentions: ['5215550001', '91@lid'] }
  const mentioned = (chat: string) => {
    const { extendedTextMessage: text } = compose(mention, { names, chat, options: {} })
    return [text?.text, text?.contextInfo?.mentionedJid]
  }
  const phone = '5215550001@s.whatsapp.net'
  assert.deepEqual(mentioned('1@g.us'), ['@5215550001 y @5215550001', [phone, phone]])
  assert.deepEqual(mentioned('2@g.us'), ['@91 y @91', ['91@lid', '91@lid']])
  assert.deepEqual(mentioned('3@g.us'), ['@91 y @91', ['91@lid', '91@lid']])
  assert.equal(names.nameIn('2@g.us', '5215559999:3@s.whatsapp.net'), '5215559999@s.whatsapp.net')
})

test('quotes without repeating what the quoted message quoted', () => {
  const raw = withContext({ conversation: 'dos' }, { stanzaId: 'A', quotedMessage: {} })
  const quote = { id: 'B', chat: CHAT, fromMe: false, sender: { jid: CHAT }, raw }
  const { extendedTextMessage: text } = composeFor('tres', { quote, expiresIn: 60 })
  assert.deepEqual(text?.contextInfo, {
    stanzaId: 'B',
    participant: CHAT,
    quotedMessage: { extendedTextMessage: { text: 'dos', contextInfo: undefined } },
    expiration: 60
  })
  const elsewhere = composeFor('en privado', { quote: { ...quote, chat: '1@g.us' } })
  assert.equal(elsewhere.extendedTextMessage?.contextInfo?.remoteJid, '1@g.us')
})

test('forwards the content only, counting how many times', () => {
  const raw: proto.Message = {
    ephemeralMessage: {
      message: {
        imageMessage: {
          url: 'x',
          contextInfo: { stanzaId: 'A', isForwarded: true, forwardingScore: 3, expiration: 60 }
        }
      }
    },
    messageContextInfo: { messageSecret: Buffer.from('secret') }
  }
  assert.deepEqual(composeFor({ forward: { raw } }), {
    imageMessage: { url: 'x', contextInfo: { isForwarded: true, forwardingScore: 4 } }
  })
})

test('looks inside the wrappers of a message', () => {
  const text = { extendedTextMessage: { text: 'hola' } }
  assert.equal(parseMessage({ ephemeralMessage: { message: text } }).text, 'hola')
  const once = parseMessage({
    ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: {} } } } }
  })
  assert.ok(once.content.type === 'image' && once.content.viewOnce)
  const note = parseMessage({ ptvMessage: { seconds: 3 } }).content
  assert.ok(note.type === 'video' && note.note && note.seconds === 3)
  assert.deepEqual(parseMessage({}).content, { type: 'unsupported', kind: 'empty' })
  assert.deepEqual(parseMessage({ orderMessage: {} }).content, {
    type: 'unsupported',
    kind: 'orderMessage'
  })
})

test('reads what people choose in the messages of a business', () => {
  const choices: [proto.Message, string, string | undefined][] = [
    [{ buttonsResponseMessage: { selectedButtonId: 'a', selectedDisplayText: 'A' } }, 'a', 'A'],
    [{ listResponseMessage: { title: 'B', singleSelectReply: { selectedRowId: 'b' } } }, 'b', 'B'],
    [{ templateButtonReplyMessage: { selectedId: 'c', selectedDisplayText: 'C' } }, 'c', 'C'],
    [flowAnswer('{"id":"d"}'), 'd', 'D'],
    [flowAnswer('not json'), 'flow', 'D'],
    [flowAnswer('{"id":4}'), 'flow', 'D']
  ]
  for (const [message, id, label] of choices) {
    const { content, text } = parseMessage(message)
    assert.deepEqual([content, text], [{ type: 'choice', id, label }, label])
  }
})

function flowAnswer(paramsJson: string): proto.Message {
  const nativeFlowResponseMessage = { name: 'flow', paramsJson }
  return { interactiveResponseMessage: { body: { text: 'D' }, nativeFlowResponseMessage } }
}

test('tells the server the kind of each message', () => {
  const key = { id: 'A', fromMe: true }
  const describe = (message: proto.Message) => {
    const { type, mediaType, edit, quiet, meta } = traitsOf(message)
    return [type, mediaType, edit, quiet, meta?.attrs]
  }
  assert.deepEqual(describe({ conversation: 'x' }), [
    'text',
    undefined,
    undefined,
    false,
    undefined
  ])
  assert.deepEqual(describe({ audioMessage: { ptt: true } }).slice(0, 2), ['media', 'ptt'])
  assert.deepEqual(describe({ videoMessage: { gifPlayback: true } }).slice(0, 2), ['media', 'gif'])
  assert.deepEqual(describe({ viewOnceMessage: { message: { imageMessage: {} } } }), [
    'media',
    'image',
    undefined,
    false,
    { view_once: 'true' }
  ])
  assert.deepEqual(describe({ reactionMessage: { key, text: '👍' } }).slice(0, 4), [
    'reaction',
    undefined,
    undefined,
    true
  ])
  assert.equal(describe({ reactionMessage: { key, text: '' } })[2], '7')
  assert.equal(describe({ protocolMessage: { key, type: 0 } })[2], '7')
  assert.equal(describe({ protocolMessage: { key: { ...key, fromMe: false } } })[2], '8')
  assert.equal(
    describe({ editedMessage: { message: { protocolMessage: { key, type: 14 } } } })[2],
    '1'
  )
  assert.equal(describe({ pinInChatMessage: { key, type: 1 } })[2], '2')
  assert.deepEqual(describe({ pollCreationMessageV3: {} })[4], { polltype: 'creation' })
  assert.deepEqual(describe({ pollUpdateMessage: {} })[4], { polltype: 'vote' })
  assert.deepEqual(describe({ encEventResponseMessage: {} })[4], { event_type: 'response' })
})

test('hides the length of a message with padding', () => {
  for (let length = 0; length < 40; length++) {
    const message = Buffer.alloc(length, 7)
    const padded = pad(message)
    assert.ok(padded.length > length && padded.length <= length + 16)
    assert.deepEqual(unpad(padded), message)
  }
  for (const invalid of [[], [0], [5], [1, 2, 3], [9, 3, 2, 3]]) {
    assert.equal(unpad(Buffer.from(invalid)), undefined)
  }
})
