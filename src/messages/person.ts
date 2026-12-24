import { isPerson, toUserJid, userOf } from '../binary/jid.ts'
import type { AddressBook } from '../session/addresses.ts'

export interface Person {
  /** Address by phone number if WhatsApp reveals it, or by private identifier if it does not. */
  jid: string
  /** Digits of the phone number, when it is known. */
  phone: string | undefined
  /** Private identifier, when it is known. */
  lid: string | undefined
  /** The username that they chose, when it is known. Whoever has one can hide their number. */
  username: string | undefined
  /** The name they chose, when the message carries it. */
  name: string | undefined
}

/** The person must be loaded in the address book for both identifiers to appear. */
export function personOf(addresses: AddressBook, jid: string, name?: string): Person {
  const phone = addresses.phoneOf(jid)
  return {
    jid: phone ?? toUserJid(jid),
    phone: phone && userOf(phone),
    lid: addresses.lidOf(jid),
    username: addresses.usernameOf(jid),
    name
  }
}

/** Address of a chat for the application. For people it follows the same rule as `Person.jid`. */
export function publicJid(addresses: AddressBook, jid: string): string {
  return isPerson(jid) ? (addresses.phoneOf(jid) ?? toUserJid(jid)) : jid
}
