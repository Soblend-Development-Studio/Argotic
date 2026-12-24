import { isBroadcast, isGroup, toUserJid } from '../binary/jid.ts'
import { findChild, node, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { uint32 } from '../bytes.ts'
import type { DecryptFailure } from '../errors.ts'
import { keyNodes, parseBundle } from '../session/prekeys.ts'
import type { Link } from './link.ts'
import type { Origin } from './origin.ts'
import type { Outbox, Roster } from './outbox.ts'
import { receiptAttributes } from './receipts.ts'
import type { SentLog } from './sent-log.ts'

const MAX_REMEMBERED = 512
/** After asking this many times it is clear that another copy will not help. */
const MAX_REQUESTS = 5
/** A device that keeps asking has a problem that we cannot solve. */
const MAX_ANSWERS = 10

const REASON_CODES: Partial<Record<DecryptFailure, string>> = {
  'no-session': '1',
  'no-sender-key': '1',
  'no-prekey': '3',
  malformed: '4',
  'too-far-ahead': '6',
  'bad-mac': '7'
}

/** Recovers messages that a device could not decrypt, by sending them again. */
export class Retries {
  private readonly link: Link
  private readonly outbox: Outbox
  private readonly roster: Roster
  private readonly sentLog: SentLog
  private readonly requested = new BoundedMap<number>(MAX_REMEMBERED)
  private readonly answered = new BoundedMap<number>(MAX_REMEMBERED)

  constructor(link: Link, parts: { outbox: Outbox; roster: Roster; sentLog: SentLog }) {
    this.link = link
    this.outbox = parts.outbox
    this.roster = parts.roster
    this.sentLog = parts.sentLog
  }

  /**
   * Asks for a message again, unless that did not help before, and returns whether it did. Our keys
   * go with the request, although WhatsApp Web only adds them from the second one, because without
   * them the sender may repeat what we could not read.
   */
  request(message: BinaryNode, reason: DecryptFailure): boolean {
    const { id, t, category } = message.attrs
    const key = `${message.attrs.from}/${message.attrs.participant ?? ''}/${id}`
    const before = this.requested.get(key) ?? Number(findChild(message, 'enc')?.attrs.count ?? 0)
    const count = before + 1
    if (count > MAX_REQUESTS) return false
    this.requested.set(key, count)
    const { deviceIdentity } = this.link.account
    const bundle = this.link.issueBundle()
    const keys = keyNodes(bundle)
    if (deviceIdentity) keys.push(node('device-identity', {}, deviceIdentity))
    this.link.reply(
      node('receipt', { ...receiptAttributes(message), type: 'retry', category }, [
        node('retry', { count: String(count), id, t, v: '1', error: REASON_CODES[reason] ?? '0' }),
        node('registration', {}, uint32(bundle.registrationId)),
        node('keys', {}, keys)
      ])
    )
    return true
  }

  /** Sends a message again to the only device that asks for it. */
  async answer(receipt: BinaryNode, origin: Origin): Promise<void> {
    const { id, count } = findChild(receipt, 'retry')?.attrs ?? {}
    const sent = id === undefined ? undefined : this.sentLog.find(id)
    if (!sent || !(await this.wasSentTo(sent.chat, origin))) return
    const key = `${origin.sender}/${id}`
    const answers = (this.answered.get(key) ?? 0) + 1
    if (answers > MAX_ANSWERS) return
    this.answered.set(key, answers)
    await this.outbox.resend(sent, {
      receipt,
      device: origin.sender,
      attempt: Number(count ?? 1),
      bundle: findChild(receipt, 'keys') && parseBundle(receipt)
    })
  }

  /** Otherwise anybody could ask for a message of another chat and get it. */
  private async wasSentTo(chat: string, { chat: claimed, sender }: Origin): Promise<boolean> {
    const { addresses, keyRing } = this.link
    if (addresses.signalAddress(chat) !== addresses.signalAddress(claimed)) return false
    if (isGroup(chat)) {
      const person = addresses.signalAddress(toUserJid(sender))
      const { members } = await this.roster.of(chat)
      return members.some(member => addresses.signalAddress(member) === person)
    }
    if (!isBroadcast(chat)) return true
    await keyRing.groupKeyHolders.load([chat])
    return keyRing.groupKeyHolders.get(chat)?.has(addresses.signalAddress(sender)) === true
  }
}
