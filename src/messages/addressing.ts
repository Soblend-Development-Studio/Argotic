import { isGroup, toUserJid, userOf } from '../binary/jid.ts'
import type { BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import type { AddressBook } from '../session/addresses.ts'

const MAX_GROUPS = 1024

/** Which of the two identifiers of a person a chat uses. */
export type Addressing = 'lid' | 'pn'

/** Names people the way each chat does. Groups are being moved from one identifier to the other. */
export class WireNames {
  private readonly addresses: AddressBook
  private readonly groups = new BoundedMap<Addressing>(MAX_GROUPS)

  constructor(addresses: AddressBook) {
    this.addresses = addresses
  }

  learn(chat: string, addressing: string | undefined): void {
    if (addressing === 'lid' || addressing === 'pn') this.groups.set(chat, addressing)
  }

  learnFrom({ attrs }: BinaryNode): void {
    if (attrs.addressing_mode && attrs.from) this.learn(attrs.from, attrs.addressing_mode)
  }

  addressingOf(chat: string): Addressing {
    return (isGroup(chat) && this.groups.get(chat)) || 'lid'
  }

  /** Name of a person inside a message, in the form that the rest of the chat will recognise. */
  nameIn(chat: string, jid: string): string {
    const { addresses } = this
    const known = this.addressingOf(chat) === 'lid' ? addresses.lidOf(jid) : addresses.phoneOf(jid)
    return known ?? toUserJid(jid)
  }

  /** Mentions work only if the text has the same identifiers as the list of people mentioned. */
  renameMentions(
    chat: string,
    text: string,
    mentions: readonly string[]
  ): { text: string; mentionedJid: string[] } {
    let renamed = text
    const mentionedJid = mentions.map(jid => {
      const name = this.nameIn(chat, jid)
      if (name !== toUserJid(jid)) {
        renamed = renamed.replaceAll(`@${userOf(jid)}`, `@${userOf(name)}`)
      }
      return name
    })
    return { text: renamed, mentionedJid }
  }
}
