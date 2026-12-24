import { isPerson, toUserJid } from '../binary/jid.ts'
import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { ownCopy } from '../bytes.ts'
import { hmacSha256 } from '../crypto/primitives.ts'
import type { StanzaHandler } from '../session/session.ts'
import { ByteReader, ByteWriter } from '../signal/bytes.ts'
import type { Records } from '../store/records.ts'
import type { Link } from './link.ts'
import { isOwn } from './origin.ts'

const MAX_PEOPLE = 1024
const WEEK_S = 7 * 24 * 3600
/** A token is valid during the week in which it was given and the next three. */
const VALID_WEEKS = 4
const SALT_ID = 'contact-salt'

interface Trust {
  /** The token that this person gave us. Empty if there is none. */
  token: Buffer
  /** Seconds. */
  receivedAt: number
  /** When we last gave a token to this person, in seconds. Zero if never. */
  givenAt: number
}

const NO_TRUST: Trust = { token: Buffer.alloc(0), receivedAt: 0, givenAt: 0 }

const writer = new ByteWriter()

/**
 * WhatsApp limits how many strangers an account can write to. People who talk give a token to each
 * other, and whoever writes attaches the one of the recipient to prove that they are not strangers.
 * Before that, messages carry a proof derived from a secret that the account receives when it is
 * linked.
 */
export class TrustTokens implements StanzaHandler {
  private readonly link: Link
  private readonly records: Records<Trust>
  private readonly giving = new Set<string>()
  private salt: Buffer | undefined

  constructor(link: Link) {
    this.link = link
    this.records = link.storage.records('trust-token', MAX_PEOPLE, { restore, serialize })
    link.storage.track({ clear: () => (this.salt = undefined) })
  }

  async load(): Promise<void> {
    this.salt = await this.link.storage.read('account', SALT_ID)
  }

  /** Must be called before `nodesFor`. The person must be loaded in the address book. */
  loadPerson(person: string): Promise<void> | undefined {
    return this.applies(person) ? this.records.load([this.keyOf(person)]) : undefined
  }

  /** The token that a person gave us, if it is still valid. */
  tokenOf(person: string): Buffer | undefined {
    if (!this.applies(person)) return undefined
    const { token, receivedAt } = this.records.get(this.keyOf(person)) ?? NO_TRUST
    const isValid = token.length > 0 && this.currentWeek - weekOf(receivedAt) < VALID_WEEKS
    return isValid ? token : undefined
  }

  /** What a message or a query about this person has to carry. */
  nodesFor(person: string): BinaryNode[] {
    if (!this.applies(person)) return []
    const token = this.tokenOf(person)
    if (token) return [node('tctoken', {}, token)]
    const lid = this.link.addresses.lidOf(person)
    return this.salt && lid ? [node('cstoken', {}, hmacSha256(this.salt, Buffer.from(lid)))] : []
  }

  /** Gives a token to somebody we have written to, unless they already have the one of this week. */
  give(person: string): void {
    if (!this.applies(person)) return
    const key = this.keyOf(person)
    const { givenAt } = this.records.get(key) ?? NO_TRUST
    if (weekOf(givenAt) === this.currentWeek || this.giving.has(key)) return
    this.giving.add(key)
    const now = Math.floor(this.link.now / 1000)
    const token = node('token', { jid: key, t: String(now), type: 'trusted_contact' })
    this.link
      .ask({ xmlns: 'privacy', type: 'set', content: [node('tokens', {}, [token])] })
      .then(
        () => this.records.set(key, { ...(this.records.get(key) ?? NO_TRUST), givenAt: now }),
        // The next message tries again.
        () => undefined
      )
      .finally(() => this.giving.delete(key))
  }

  /** Receives the notification of a token that somebody gave us. */
  async process(notice: BinaryNode): Promise<void> {
    const { from = '', sender_lid: lid } = notice.attrs
    const { addresses } = this.link
    await addresses.load([from])
    addresses.learn(from, lid)
    for (const child of childrenOf(findChild(notice, 'tokens'))) {
      const token = bytesOf(child)
      if (child.attrs.type !== 'trusted_contact' || !token) continue
      await this.accept(from, { token, receivedAt: Number(child.attrs.t ?? 0) })
    }
  }

  /** The person must be loaded in the address book. */
  async accept(person: string, trust: Partial<Trust>): Promise<void> {
    const key = this.keyOf(person)
    await this.records.load([key])
    const known = this.records.get(key) ?? NO_TRUST
    if (trust.receivedAt !== undefined && trust.receivedAt < known.receivedAt) return
    this.records.set(key, { ...known, ...trust })
  }

  /** Undefined when the account no longer has the secret. */
  acceptSalt(salt: Buffer | undefined): void {
    this.salt = salt && ownCopy(salt)
    this.link.storage.journal.put('account', SALT_ID, this.salt)
  }

  private get currentWeek(): number {
    return weekOf(this.link.now / 1000)
  }

  private applies(person: string): boolean {
    return isPerson(person) && !isOwn(person, this.link.account)
  }

  private keyOf(person: string): string {
    return this.link.addresses.lidOf(person) ?? toUserJid(person)
  }
}

function weekOf(seconds: number): number {
  return Math.floor(seconds / WEEK_S)
}

function serialize({ token, receivedAt, givenAt }: Trust): Buffer {
  return writer.reset().uint32(receivedAt).uint32(givenAt).block(token).finish()
}

function restore(bytes: Buffer): Trust {
  const reader = new ByteReader(bytes)
  const receivedAt = reader.uint32()
  const givenAt = reader.uint32()
  return { token: reader.block(), receivedAt, givenAt }
}
