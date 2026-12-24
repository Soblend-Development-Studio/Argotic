import { isLid, toJid, toUserJid } from '../binary/jid.ts'
import { findChild, node, textOf } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import type { AddressBook } from './addresses.ts'
import { usync, type Ask } from './usync.ts'

/** What WhatsApp needs to recognise somebody that this account may not know. */
export interface Identity {
  /** The private identifier, or the address by phone number while the other one is not known. */
  jid: string
  phone: string | undefined
  /** Only if the phone number is hidden. */
  username: string | undefined
}

/**
 * For some requests the private identifier of a person is not enough: it goes with the phone
 * number, or with the username of whoever hides it.
 */
export async function identify(
  people: readonly string[],
  addresses: AddressBook,
  ask: Ask
): Promise<Identity[]> {
  const jids = people.map(person => toUserJid(toJid(person)))
  await addresses.load(jids)
  await learnUsernames(jids, addresses, ask)
  return jids.map(jid => {
    const phone = addresses.phoneOf(jid)
    const username = phone ? undefined : addresses.usernameOf(jid)
    if (!phone && !username) {
      const text = `Neither the phone number nor the username of ${jid} is known`
      throw new ArgoticError('INVALID_ARGUMENT', text)
    }
    return { jid: addresses.lidOf(jid) ?? jid, phone, username }
  })
}

/** Usually they are known, because messages carry the one of whoever hides their number. */
async function learnUsernames(
  jids: readonly string[],
  addresses: AddressBook,
  ask: Ask
): Promise<void> {
  const unnamed = jids.filter(
    jid => isLid(jid) && !addresses.phoneOf(jid) && !addresses.usernameOf(jid)
  )
  if (unnamed.length === 0) return
  const answers = await usync(ask, {
    mode: 'query',
    context: 'interactive',
    protocols: [node('username')],
    users: unnamed.map(jid => node('user', { jid }))
  })
  for (const answer of answers) {
    addresses.learnUsername(answer.attrs.jid, textOf(findChild(answer, 'username')))
  }
}
