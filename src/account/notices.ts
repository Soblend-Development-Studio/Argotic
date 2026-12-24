import { isGroup } from '../binary/jid.ts'
import { childrenOf, textOf, type BinaryNode } from '../binary/node.ts'
import type { GroupEvents } from '../groups/events.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import { personOf } from '../messages/person.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { AccountEvents } from './events.ts'
import type { Privacy } from './privacy.ts'

type NoticeEvents = Pick<AccountEvents, 'contact'> & Pick<GroupEvents, 'group'>

/** Receives notifications of the types `account_sync`, `picture` and `status`. */
export class AccountNotices implements StanzaHandler {
  private readonly link: Link
  private readonly privacy: Privacy
  private readonly emit: Emit<NoticeEvents>

  constructor(link: Link, privacy: Privacy, emit: Emit<NoticeEvents>) {
    this.link = link
    this.privacy = privacy
    this.emit = emit
  }

  async process(notice: BinaryNode): Promise<void> {
    const { type, from = '' } = notice.attrs
    if (type === 'account_sync') {
      this.receiveSync(notice)
      return
    }
    if (isGroup(from)) {
      await this.announceGroupPicture(notice)
      return
    }
    await this.link.addresses.load([from])
    const person = personOf(this.link.addresses, from)
    for (const change of childrenOf(notice)) {
      if (type === 'picture') {
        this.emit('contact', { person, type, isRemoved: change.tag === 'delete' })
      } else if (change.tag === 'set') {
        this.emit('contact', { person, type: 'about', about: textOf(change) ?? '' })
      }
    }
  }

  /** Another device of this account changed something. */
  private receiveSync(notice: BinaryNode): void {
    for (const { tag } of childrenOf(notice)) {
      if (tag === 'devices') this.link.devices.forget(this.link.account.jid)
      else if (tag === 'privacy') this.privacy.forget()
    }
  }

  private async announceGroupPicture(notice: BinaryNode): Promise<void> {
    const { from: group = '', t } = notice.attrs
    const { addresses } = this.link
    for (const { tag, attrs } of childrenOf(notice)) {
      const { author } = attrs
      if (author) await addresses.load([author])
      this.emit('group', {
        group,
        type: 'pictureChanged',
        isRemoved: tag === 'delete',
        author: author ? personOf(addresses, author) : undefined,
        timestamp: new Date(Number(t) * 1000)
      })
    }
  }
}
