import { Server, formatJid, isLid, toUserJid, userOf } from '../binary/jid.ts'
import { childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { Records } from '../store/records.ts'
import type { SessionStore } from '../store/session-store.ts'
import type { AddressBook } from './addresses.ts'
import { usync, type Ask } from './usync.ts'

const MAX_USERS = 1024
const MAX_USERS_PER_QUERY = 256
/**
 * Changes are notified, and the server also says when a message has missed a device, so this only
 * bounds how long a list that nobody uses can be wrong. WhatsApp Web keeps them for 35 days.
 */
const TRUST_MS = 30 * 24 * 3600 * 1000
/** Somebody without WhatsApp may install it at any moment, and nobody notifies that. */
const TRUST_NOBODY_MS = 10 * 60 * 1000

const DEVICES_QUERY = node('devices', { version: '2' })
const LID_QUERY = node('lid')

interface DeviceList {
  expiresAt: number
  /** Device numbers. A trailing `h` marks the ones that Meta hosts for a business. */
  devices: string[]
}

/** Knows which devices each user has, because every one of them needs its own copy of a message. */
export class DeviceDirectory {
  private readonly records: Records<DeviceList>
  private readonly addresses: AddressBook
  private readonly ask: Ask

  constructor(storage: SessionStore, addresses: AddressBook, ask: Ask) {
    this.addresses = addresses
    this.ask = ask
    this.records = storage.records('devices', MAX_USERS, {
      restore: bytes => {
        const [expiresAt, ...devices] = bytes.toString().split(',')
        return { expiresAt: Number(expiresAt), devices }
      },
      serialize: ({ expiresAt, devices }) => Buffer.from([expiresAt, ...devices].join(','))
    })
  }

  /** Loads what is already known about these users, without asking the server. */
  recall(users: readonly string[]): Promise<void> | undefined {
    const wait = this.addresses.load(users)
    if (wait) return wait.then(() => this.recall(users))
    return this.records.load(users.map(user => this.keyOf(user)))
  }

  /** Loads the lists of these users, asking the server for the ones that are not known. */
  load(users: readonly string[]): Promise<void> | undefined {
    const wait = this.recall(users)
    if (wait) return wait.then(() => this.load(users))
    const unknown = users.filter(user => !this.isKnown(user))
    if (unknown.length === 0) return undefined
    // A notice may make us forget one of the others while the answer comes.
    return this.fetch(unknown).then(() => this.load(users))
  }

  /** Asks for the lists of these users again. The ones there were are used in the meantime. */
  async refresh(users: readonly string[]): Promise<void> {
    await this.addresses.load(users)
    await this.fetch(users)
  }

  /** Whether the list of a user, which must be loaded, is there and can be trusted. */
  isKnown(user: string): boolean {
    const list = this.records.get(this.keyOf(user))
    return list !== undefined && list.expiresAt > Date.now()
  }

  /** Addresses of the devices of a user, with the server that `user` has. Must be loaded. */
  of(user: string): string[] {
    const list = this.records.get(this.keyOf(user))
    if (!list) return []
    const name = userOf(user)
    const [server, hosted] = isLid(user)
      ? [Server.Lid, Server.HostedLid]
      : [Server.User, Server.Hosted]
    return list.devices.map(device =>
      device.endsWith('h')
        ? formatJid(name, hosted, Number(device.slice(0, -1)))
        : formatJid(name, server, Number(device))
    )
  }

  forget(user: string): void {
    this.records.delete(this.keyOf(user))
    this.records.delete(toUserJid(user))
  }

  /** Both identifiers of a person share one list, under the private one if it is known. */
  private keyOf(user: string): string {
    return this.addresses.lidOf(user) ?? toUserJid(user)
  }

  private async fetch(users: readonly string[]): Promise<void> {
    const requests: Promise<void>[] = []
    for (let start = 0; start < users.length; start += MAX_USERS_PER_QUERY) {
      requests.push(this.fetchPart(users.slice(start, start + MAX_USERS_PER_QUERY)))
    }
    await Promise.all(requests)
  }

  private async fetchPart(users: readonly string[]): Promise<void> {
    const answers = await usync(this.ask, {
      mode: 'query',
      context: 'message',
      protocols: [DEVICES_QUERY, LID_QUERY],
      users: users.map(user => node('user', { jid: toUserJid(user) }))
    })
    for (const answer of answers) {
      const { jid } = answer.attrs
      if (!jid) continue
      this.addresses.learn(jid, findChild(answer, 'lid')?.attrs.val)
      this.remember(jid, findChild(findChild(answer, 'devices'), 'device-list'))
    }
    // Nobody is known to have no devices, so an empty list saves asking on every message.
    for (const user of users) {
      if (!this.isKnown(user)) this.remember(user, undefined)
    }
  }

  private remember(user: string, list: BinaryNode | undefined): void {
    const devices = childrenOf(list)
      .filter(({ tag, attrs }) => tag === 'device' && /^\d+$/.test(attrs.id ?? ''))
      .map(({ attrs }) => (attrs.is_hosted === 'true' ? `${attrs.id}h` : attrs.id!))
    const trustMs = devices.length > 0 ? TRUST_MS : TRUST_NOBODY_MS
    this.records.set(this.keyOf(user), { expiresAt: Date.now() + trustMs, devices })
  }
}
