import { isBroadcast, isGroup, isNewsletter, toUserJid } from '../binary/jid.ts'
import { bytesOf, childrenOf, filterChildren, findChild, type BinaryNode } from '../binary/node.ts'
import { asBuffer } from '../bytes.ts'
import { DecryptError } from '../errors.ts'
import { Message, decode, type proto } from '../proto/index.ts'
import type { StanzaHandler } from '../session/session.ts'
import { senderKeyId, sessionId } from '../signal/keyring.ts'
import { preKeyIdOf } from '../signal/messages.ts'
import { joinWaits } from '../store/waits.ts'
import type { WireNames } from './addressing.ts'
import type { Announcer, Arrival } from './announcer.ts'
import type { Link } from './link.ts'
import { learnPeople, peopleIn, readOrigin, type Origin } from './origin.ts'
import type { Outbox } from './outbox.ts'
import { unpad } from './padding.ts'
import type { Receipts } from './receipts.ts'
import type { Retries } from './retries.ts'
import type { SecretVault } from './secrets.ts'
import { loadSessions } from './signal-sessions.ts'
import { contentKey } from './structure.ts'
import { PeerRequest, ProtocolType } from './traits.ts'

const INVALID_MESSAGE = 491
const UNRECOGNIZED_STANZA = 488

/** Messages that WhatsApp withholds on purpose. The phone would not hand them over either. */
const WITHHELD: ReadonlySet<string | undefined> = new Set([
  'acp_unavailable_fanout',
  'bot_unavailable_fanout',
  'hosted_unavailable_fanout',
  'sender_drop',
  'view_once',
  'view_once_unavailable_fanout'
])

const NO_BYTES = Buffer.alloc(0)

export interface InboxParts {
  announcer: Announcer
  names: WireNames
  outbox: Outbox
  receipts: Receipts
  retries: Retries
  vault: SecretVault
}

/** Decrypts the messages that arrive, and answers for each one so that it is not sent again. */
export class Inbox implements StanzaHandler {
  /** The next stanza waits for what `process` returns, so that events keep the order of arrival. */
  readonly ordered = true
  private readonly link: Link
  private readonly parts: InboxParts

  constructor(link: Link, parts: InboxParts) {
    this.link = link
    this.parts = parts
  }

  prepare(stanzas: readonly BinaryNode[]): Promise<void> | undefined {
    const { account, addresses, keyRing } = this.link
    const people = addresses.load(stanzas.flatMap(peopleIn))
    if (people) return people
    const devices: string[] = []
    const scoped: string[] = []
    const senderKeys: string[] = []
    const preKeys: string[] = []
    for (const stanza of stanzas) {
      learnPeople(stanza, addresses)
      const { sender } = readOrigin(stanza, account)
      const scope = scopeOf(stanza)
      for (const { tag, attrs, content } of childrenOf(stanza)) {
        if (tag !== 'enc') continue
        if (attrs.type === 'skmsg') {
          senderKeys.push(senderKeyId(stanza.attrs.from!, addresses.signalAddress(sender)))
          continue
        }
        if (scope) scoped.push(sessionId(addresses.signalAddress(sender), scope))
        else devices.push(sender)
        const preKey = attrs.type === 'pkmsg' && preKeyIdOf(content as Buffer)
        if (preKey) preKeys.push(preKey)
      }
    }
    return joinWaits([
      loadSessions(this.link, devices),
      keyRing.sessions.load(scoped),
      keyRing.loadSenderKeys(senderKeys),
      keyRing.preKeys.load(preKeys)
    ])
  }

  process(stanza: BinaryNode): void | Promise<void> {
    const { names } = this.parts
    names.learnFrom(stanza)
    const origin = readOrigin(stanza, this.link.account)
    const { id = '', t, notify: name, server_id: serverId } = stanza.attrs
    const arrival: Arrival = {
      id,
      origin,
      timestamp: Number(t) * 1000,
      name,
      serverId: serverId ? Number(serverId) : undefined
    }
    if (isNewsletter(origin.chat)) return this.receivePublic(stanza, arrival)
    const envelopes = filterChildren(stanza, 'enc')
    if (envelopes.length === 0) {
      this.receiveNothing(stanza, arrival)
      return
    }
    const messages: proto.Message[] = []
    let failure: DecryptError | undefined
    for (const envelope of envelopes) {
      try {
        messages.push(this.open(envelope, stanza, arrival))
      } catch (error) {
        if (!(error instanceof DecryptError)) {
          this.link.acknowledge(stanza, INVALID_MESSAGE)
          throw error
        }
        if (error.reason !== 'duplicate') failure ??= error
      }
    }
    // The key of a group may fail to arrive in a message that can be read without it.
    if (failure && !messages.some(contentKey)) {
      this.recover(stanza, arrival, failure)
      return
    }
    return this.announce(messages, arrival, () => this.parts.receipts.confirm(stanza, origin))
  }

  /** `confirm` runs last, so that a message is not lost if the process ends before announcing it. */
  private announce(
    messages: readonly proto.Message[],
    arrival: Arrival,
    confirm: () => void
  ): void | Promise<void> {
    const { announcer } = this.parts
    const finish = () => {
      announcer.announce(messages, arrival)
      confirm()
    }
    const wait = joinWaits(messages.map(message => announcer.prepare(message, arrival)))
    return wait ? wait.then(finish) : finish()
  }

  private open(envelope: BinaryNode, stanza: BinaryNode, arrival: Arrival): proto.Message {
    const { keyRing, addresses } = this.link
    const { origin } = arrival
    const from = stanza.attrs.from!
    const address = addresses.signalAddress(origin.sender)
    const body = bytesOf(envelope) ?? NO_BYTES
    const { type, state } = envelope.attrs
    let padded: Buffer
    if (type === 'skmsg') {
      padded = keyRing.decryptGroup(from, address, body)
    } else if (type === 'msg' || type === 'pkmsg') {
      const options = { keepSession: state !== 'false', scope: scopeOf(stanza) }
      padded = keyRing.decrypt(address, type, body, options)
    } else {
      throw new DecryptError('unsupported', `Messages of type ${type} cannot be decrypted`)
    }
    const plaintext = unpad(padded)
    if (!plaintext) throw new DecryptError('malformed', 'The padding of the message is not valid')
    const message = this.unwrapCopy(decode(Message, plaintext), stanza, origin)
    const share = message.senderKeyDistributionMessage?.axolotlSenderKeyDistributionMessage
    if (share && (isGroup(from) || isBroadcast(from))) {
      keyRing.acceptSenderKey(from, address, asBuffer(share))
    }
    const { chat, sender } = origin
    this.parts.vault.remember({ chat, author: toUserJid(sender), id: arrival.id }, message)
    return message
  }

  /** What another device of this account sent comes inside a message that says to whom. */
  private unwrapCopy(message: proto.Message, stanza: BinaryNode, origin: Origin): proto.Message {
    const { deviceSentMessage: copy, messageContextInfo } = message
    if (!copy?.message || !origin.fromMe) return message
    if (!stanza.attrs.recipient && copy.destinationJid) origin.chat = toUserJid(copy.destinationJid)
    return messageContextInfo && !copy.message.messageContextInfo
      ? { messageContextInfo, ...copy.message }
      : copy.message
  }

  private recover(stanza: BinaryNode, arrival: Arrival, { reason }: DecryptError): void {
    const { announcer, retries } = this.parts
    announcer.announceFailure(arrival, reason)
    if (reason !== 'unsupported' && !retries.request(stanza, reason)) this.askPhone(arrival)
    this.link.acknowledge(stanza)
  }

  /** The sender did not encrypt a copy for this device, or WhatsApp did not deliver it. */
  private receiveNothing(stanza: BinaryNode, arrival: Arrival): void {
    const unavailable = findChild(stanza, 'unavailable')
    if (!unavailable) {
      this.link.acknowledge(stanza, UNRECOGNIZED_STANZA)
      return
    }
    this.parts.announcer.announceFailure(arrival, 'unavailable')
    if (!WITHHELD.has(unavailable.attrs.type)) this.askPhone(arrival)
    this.link.acknowledge(stanza)
  }

  /** Our phone has every message. Its answer arrives as a message of its own. */
  private askPhone({ id, origin }: Arrival): void {
    const { chat, sender, fromMe } = origin
    const shared = isGroup(chat) || isBroadcast(chat)
    const participant = shared && !fromMe ? toUserJid(sender) : undefined
    this.parts.outbox
      .sendToPhone({
        protocolMessage: {
          type: ProtocolType.PeerDataRequest,
          peerDataOperationRequestMessage: {
            peerDataOperationRequestType: PeerRequest.MessageResend,
            placeholderMessageResendRequest: [
              { messageKey: { remoteJid: chat, fromMe, id, participant } }
            ]
          }
        }
      })
      // The application already knows that the message could not be read.
      .catch(() => undefined)
  }

  /** The messages of a channel are not encrypted, and changes repeat the id of the original. */
  private receivePublic(stanza: BinaryNode, arrival: Arrival): void | Promise<void> {
    const body = bytesOf(findChild(stanza, 'plaintext'))
    const { edit } = stanza.attrs
    const key = { id: arrival.id, fromMe: true }
    let message: proto.Message | undefined
    try {
      message = body && body.length > 0 ? decode(Message, body) : undefined
    } catch (error) {
      this.link.acknowledge(stanza, INVALID_MESSAGE)
      throw error
    }
    if (edit && message) {
      const type = ProtocolType.MessageEdit
      message = { protocolMessage: { key, type, editedMessage: message } }
    } else if (edit) {
      message = { protocolMessage: { key, type: ProtocolType.Revoke } }
    }
    return this.announce(message ? [message] : [], arrival, () => this.link.acknowledge(stanza))
  }
}

function scopeOf(stanza: BinaryNode): 'status' | undefined {
  return findChild(stanza, 'meta')?.attrs.session_scope === 'status' ? 'status' : undefined
}
