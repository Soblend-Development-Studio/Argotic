import { randomBytes } from 'node:crypto'
import { ENGINES } from '../engines/index.ts'
import type { Stanza, TextMessage } from '../engines/engine.ts'
import type { LibraryName } from '../libraries.ts'
import { timeEach } from '../stopwatch.ts'
import type { Measures } from './scenario.ts'

export interface CodecOptions {
  warmUp: number
  count: number
}

/** The nodes that a bot sees most, and the protobuf of their content. Results in microseconds. */
export async function measureCodec(library: LibraryName, options: CodecOptions): Promise<Measures> {
  const engine = await ENGINES[library]()
  // V8 only remembers so many shapes of objects, and the protobuf of Baileys uses all of them. This
  // leaves room for its nodes, which otherwise take three times longer to decode.
  global.gc!()
  // Argotic writes every node in the same memory, so what is going to be used later has to be copied.
  const text = Buffer.from(await engine.encodeNode(receivedText()))
  const group = Buffer.from(await engine.encodeNode(groupOf(256)))
  const outgoing = sentText()
  const receipt = stanza('receipt', { id: '3EB0C767D26A8B5C1F2E', to: '90071992547@lid' })
  const message = textMessage()
  const content = engine.encodeMessage(message)
  return {
    decodeText: await timeEach(options, () => engine.decodeNode(text)),
    encodeText: await timeEach(options, () => engine.encodeNode(outgoing)),
    encodeReceipt: await timeEach(options, () => engine.encodeNode(receipt)),
    decodeMessage: await timeEach(options, () => engine.decodeMessage(content)),
    encodeMessage: await timeEach(options, () => engine.encodeMessage(message)),
    decodeGroup: await timeEach({ warmUp: options.warmUp / 10, count: options.count / 10 }, () =>
      engine.decodeNode(group)
    )
  }
}

function stanza(tag: string, attrs: Stanza['attrs'], content?: Stanza['content']): Stanza {
  return { tag, attrs, content }
}

function receivedText(): Stanza {
  const attributes = {
    from: '90071992547@lid',
    type: 'text',
    id: '3EB0C767D26A8B5C1F2E',
    sender_pn: '5215550001000@s.whatsapp.net',
    addressing_mode: 'lid',
    notify: 'Ana',
    t: '1766500000'
  }
  return stanza('message', attributes, [enc(180)])
}

/** A text for somebody with two devices, with the copy for the phone of the sender. */
function sentText(): Stanza {
  const devices = ['90071992547@lid', '90071992547:7@lid', '80071992500@lid']
  const attributes = { id: '3EB0C767D26A8B5C1F2E', type: 'text', to: '90071992547@lid' }
  return stanza('message', attributes, [
    stanza(
      'participants',
      {},
      devices.map(jid => stanza('to', { jid }, [enc(210)]))
    )
  ])
}

function textMessage(): TextMessage {
  return {
    conversation: 'Hola, ¿a qué hora abren mañana?',
    messageContextInfo: {
      deviceListMetadata: {
        senderKeyHash: randomBytes(10),
        senderTimestamp: 1_766_400_000,
        recipientKeyHash: randomBytes(10),
        recipientTimestamp: 1_766_300_000
      },
      deviceListMetadataVersion: 2,
      messageSecret: randomBytes(32)
    }
  }
}

function enc(size: number): Stanza {
  return stanza('enc', { v: '2', type: 'msg' }, randomBytes(size))
}

function groupOf(size: number): Stanza {
  const members = Array.from({ length: size }, (_, index) =>
    stanza('participant', {
      jid: `${90_071_992_000 + index}@lid`,
      phone_number: `${5_215_550_001_000 + index}@s.whatsapp.net`,
      ...(index < 4 ? { type: 'admin' } : {})
    })
  )
  const attributes = { id: '120363000000000001', subject: 'Vecinos', creation: '1766500000' }
  return stanza('iq', { from: '120363000000000001@g.us', type: 'result', id: '25.1-7' }, [
    stanza('group', attributes, members)
  ])
}
