import { ArgoticError } from '../errors.ts'

/**
 * Addresses are plain strings: `user@server`, or `user:device@server` for one device of a user.
 * The servers below are the ones that travel as JIDs in the binary format.
 */
export const Server = {
  User: 's.whatsapp.net',
  Lid: 'lid',
  Group: 'g.us',
  Broadcast: 'broadcast',
  Newsletter: 'newsletter',
  Hosted: 'hosted',
  HostedLid: 'hosted.lid',
  Bot: 'bot',
  Messenger: 'msgr',
  Interop: 'interop',
  Legacy: 'c.us',
  Call: 'call'
} as const

export const SERVER_JID = `@${Server.User}`
export const GROUP_SERVER_JID = `@${Server.Group}`
export const STATUS_JID = `status@${Server.Broadcast}`

const KNOWN_SERVERS: ReadonlySet<string> = new Set(Object.values(Server))

export interface JidParts {
  user: string
  device: number
  server: string
}

/** Splits a JID, or returns undefined when the text is not one. */
export function parseJid(jid: string): JidParts | undefined {
  const at = jid.lastIndexOf('@')
  if (at === -1) return undefined
  const server = jid.slice(at + 1)
  if (!KNOWN_SERVERS.has(server)) return undefined
  const colon = jid.indexOf(':')
  if (colon === -1 || colon > at) return { user: jid.slice(0, at), device: 0, server }
  const device = Number(jid.slice(colon + 1, at))
  if (!Number.isInteger(device) || device < 0 || device > 0xffff) return undefined
  return { user: jid.slice(0, colon), device, server }
}

export function formatJid(user: string, server: string, device = 0): string {
  return device === 0 ? `${user}@${server}` : `${user}:${device}@${server}`
}

/** `521555:12@s.whatsapp.net` becomes `521555@s.whatsapp.net`. */
export function toUserJid(jid: string): string {
  const colon = jid.indexOf(':')
  if (colon === -1) return jid
  return jid.slice(0, colon) + jid.slice(jid.indexOf('@', colon))
}

export function withDevice(userJid: string, device: number): string {
  if (device === 0) return userJid
  const at = userJid.lastIndexOf('@')
  return `${userJid.slice(0, at)}:${device}${userJid.slice(at)}`
}

export function userOf(jid: string): string {
  const colon = jid.indexOf(':')
  return jid.slice(0, colon === -1 ? jid.lastIndexOf('@') : colon)
}

export function serverOf(jid: string): string {
  return jid.slice(jid.lastIndexOf('@') + 1)
}

export function deviceOf(jid: string): number {
  const colon = jid.indexOf(':')
  return colon === -1 ? 0 : Number(jid.slice(colon + 1, jid.indexOf('@', colon)))
}

export function isGroup(jid: string): boolean {
  return jid.endsWith('@g.us')
}

export function isLid(jid: string): boolean {
  return jid.endsWith('@lid')
}

export function isPhone(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net')
}

/** Somebody, whichever of their identifiers it is. */
export function isPerson(jid: string): boolean {
  return isPhone(jid) || isLid(jid)
}

export function isNewsletter(jid: string): boolean {
  return jid.endsWith('@newsletter')
}

export function isBroadcast(jid: string): boolean {
  return jid.endsWith('@broadcast')
}

/**
 * Turns what applications usually have (a phone number, a group id, a JID) into a JID.
 * Phone numbers may carry `+`, spaces, dashes and parentheses.
 */
export function toJid(input: string): string {
  if (input.includes('@')) {
    const parts = parseJid(input.endsWith('@c.us') ? `${input.slice(0, -4)}${Server.User}` : input)
    if (parts && parts.user !== '') return formatJid(parts.user, parts.server, parts.device)
  } else {
    const digits = input.replace(/[\s()+.-]/g, '')
    if (/^\d{5,15}$/.test(digits)) return formatJid(digits, Server.User)
  }
  throw new ArgoticError('INVALID_ARGUMENT', `"${input}" is not a phone number or a JID`)
}
