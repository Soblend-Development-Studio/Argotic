import {
  Server,
  isBroadcast,
  isGroup,
  isNewsletter,
  serverOf,
  toUserJid,
  userOf
} from '../binary/jid.ts'
import { findChild, type BinaryNode } from '../binary/node.ts'
import type { AddressBook } from '../session/addresses.ts'
import type { LinkAccount } from './link.ts'

/** Where a stanza belongs and who sent it, as the server names them. */
export interface Origin {
  /** The other person, the group, the list or the channel. */
  chat: string
  /** Device that sent it. */
  sender: string
  fromMe: boolean
}

/** Who a stanza talks about. Each identifier may come with the other one of the same person. */
export function peopleIn({ attrs }: BinaryNode): string[] {
  const people: string[] = []
  for (const jid of [
    attrs.from,
    attrs.sender_pn,
    attrs.sender_lid,
    attrs.participant,
    attrs.participant_pn,
    attrs.participant_lid,
    attrs.recipient,
    attrs.peer_recipient_pn,
    attrs.peer_recipient_lid
  ]) {
    if (jid !== undefined) people.push(jid)
  }
  return people
}

/** The people in the stanza must be loaded in the address book. */
export function learnPeople({ tag, attrs }: BinaryNode, addresses: AddressBook): void {
  const { from, participant, recipient, username } = attrs
  addresses.learn(from, attrs.sender_pn ?? attrs.sender_lid)
  addresses.learn(participant, attrs.participant_pn ?? attrs.participant_lid)
  addresses.learn(recipient, attrs.peer_recipient_pn ?? attrs.peer_recipient_lid)
  // A message with the number of who wrote it and no username is how WhatsApp says they have none.
  const isNone = tag === 'message' && attrs.sender_pn !== undefined
  addresses.learnUsername(from, username ?? (isNone ? '' : undefined))
  addresses.learnUsername(participant, attrs.participant_username)
  addresses.learnUsername(recipient, attrs.peer_recipient_username)
}

export function readOrigin(stanza: BinaryNode, account: LinkAccount): Origin {
  const { from = '', participant, recipient } = stanza.attrs
  if (isGroup(from) || isBroadcast(from)) {
    const sender = withoutHosting(participant ?? from)
    return { chat: from, sender, fromMe: isOwn(sender, account) }
  }
  if (isNewsletter(from)) return { chat: from, sender: from, fromMe: false }
  const sender = withoutHosting(from)
  if (isOwn(sender, account)) {
    return { chat: toUserJid(withoutHosting(recipient ?? sender)), sender, fromMe: true }
  }
  // Bots answer in the chat where they were mentioned, which is not the one of the bot.
  const target = findChild(stanza, 'meta')?.attrs.target_chat_jid
  const chat = target && serverOf(sender) === Server.Bot ? target : sender
  return { chat: toUserJid(chat), sender, fromMe: false }
}

export function isOwn(jid: string, account: LinkAccount): boolean {
  const user = userOf(jid)
  return (
    isSameUser(user, account.jid) || (account.lid !== undefined && isSameUser(user, account.lid))
  )
}

function isSameUser(user: string, jid: string): boolean {
  return jid.startsWith(user) && (jid[user.length] === '@' || jid[user.length] === ':')
}

/** Devices that Meta hosts for a business travel with a server of their own. */
function withoutHosting(jid: string): string {
  if (jid.endsWith('@hosted')) return `${jid.slice(0, -Server.Hosted.length)}${Server.User}`
  if (jid.endsWith('@hosted.lid')) return `${jid.slice(0, -Server.HostedLid.length)}${Server.Lid}`
  return jid
}
