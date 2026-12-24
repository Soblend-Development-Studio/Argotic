import { isLid, toJid } from '../binary/jid.ts'
import { childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { Link } from '../messages/link.ts'
import { personOf, type Person } from '../messages/person.ts'
import type { AddressBook } from '../session/addresses.ts'

/** People who cannot write to this account or call it. */
export class Blocklist {
  private readonly link: Link

  /** @internal */
  constructor(link: Link) {
    this.link = link
  }

  async list(): Promise<Person[]> {
    const response = await this.link.ask({ xmlns: 'blocklist', type: 'get' })
    const items = childrenOf(findChild(response, 'list')).map(({ attrs }) => attrs)
    const { addresses } = this.link
    await addresses.load(items.flatMap(({ jid = '', pn_jid: phone = '' }) => [jid, phone]))
    return items.map(({ jid = '', pn_jid: phone, username }) => {
      addresses.learn(jid, phone)
      addresses.learnUsername(jid, username)
      return personOf(addresses, jid)
    })
  }

  add(person: string): Promise<void> {
    return this.change(person, 'block')
  }

  remove(person: string): Promise<void> {
    return this.change(person, 'unblock')
  }

  private async change(person: string, action: 'block' | 'unblock'): Promise<void> {
    const { addresses, ask, devices } = this.link
    const given = toJid(person)
    await devices.load([given])
    const jid = addresses.lidOf(given) ?? given
    // To block a private identifier, WhatsApp wants to know what else is known about the person.
    const names = action === 'block' && isLid(jid) ? otherNamesOf(given, addresses) : {}
    await ask({
      xmlns: 'blocklist',
      type: 'set',
      content: [node('item', { action, jid, ...names })]
    })
  }
}

function otherNamesOf(person: string, addresses: AddressBook): BinaryNode['attrs'] {
  const phone = addresses.phoneOf(person)
  if (phone) return { pn_jid: phone }
  const username = addresses.usernameOf(person)
  return username ? { username } : { unknown_identifier: 'true' }
}
