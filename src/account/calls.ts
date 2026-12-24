import { toUserJid } from '../binary/jid.ts'
import { childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import { createMessageId } from '../messages/outbox.ts'
import { personOf, type Person } from '../messages/person.ts'
import type { AccountEvents } from './events.ts'

export type CallState = 'accepted' | 'ended' | 'rejected' | 'ringing'

const STATES: Record<string, CallState | undefined> = {
  accept: 'accepted',
  offer: 'ringing',
  offer_notice: 'ringing',
  reject: 'rejected',
  terminate: 'ended'
}

export interface CallDetails {
  id: string
  caller: Person
  group: string | undefined
  state: CallState
  isVideo: boolean
  timestamp: Date
}

/** A call that somebody makes to this account. It can be rejected, but not answered. */
export class Call {
  readonly id: string
  readonly caller: Person
  /** Undefined if the call is not from a group. */
  readonly group: string | undefined
  readonly state: CallState
  readonly isVideo: boolean
  readonly timestamp: Date
  readonly #reject: () => Promise<void>

  /** @internal */
  constructor(details: CallDetails, reject: () => Promise<void>) {
    this.id = details.id
    this.caller = details.caller
    this.group = details.group
    this.state = details.state
    this.isVideo = details.isVideo
    this.timestamp = details.timestamp
    this.#reject = reject
  }

  /** Hangs up without answering. */
  reject(): Promise<void> {
    return this.#reject()
  }
}

/** Tells about the calls that arrive. */
export class Calls {
  /** @internal */
  readonly ordered = true
  private readonly link: Link
  private readonly emit: Emit<Pick<AccountEvents, 'call'>>

  /** @internal */
  constructor(link: Link, emit: Emit<Pick<AccountEvents, 'call'>>) {
    this.link = link
    this.emit = emit
  }

  /** @internal */
  async process(stanza: BinaryNode): Promise<void> {
    const [action] = childrenOf(stanza)
    const state = STATES[action.tag]
    if (!state) return
    const { from = '', t } = stanza.attrs
    const { 'call-id': id = '', 'group-jid': group, caller_pn: phone, media } = action.attrs
    const creator = action.attrs['call-creator'] ?? from
    const { addresses } = this.link
    await addresses.load([creator, phone ?? ''])
    addresses.learn(toUserJid(creator), phone)
    addresses.learnUsername(toUserJid(creator), action.attrs.username)
    const details = {
      id,
      caller: personOf(addresses, creator),
      group,
      state,
      isVideo: media === 'video' || findChild(action, 'video') !== undefined,
      timestamp: new Date(Number(t) * 1000)
    }
    this.emit('call', new Call(details, () => this.reject(id, from, creator)))
  }

  private async reject(id: string, from: string, creator: string): Promise<void> {
    const attributes = { 'call-id': id, 'call-creator': creator, count: '0' }
    await this.link.deliver(
      node('call', { id: createMessageId(), from: toUserJid(this.link.account.jid), to: from }, [
        node('reject', attributes)
      ])
    )
  }
}
