import { toUserJid } from '../binary/jid.ts'
import {
  childrenOf,
  filterChildren,
  findChild,
  node,
  textOf,
  type BinaryNode
} from '../binary/node.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import type { Addressing, WireNames } from '../messages/addressing.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import { isOwn } from '../messages/origin.ts'
import type { GroupRoster, Roster } from '../messages/outbox.ts'
import { personOf } from '../messages/person.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { Records } from '../store/records.ts'
import type { GroupChange, GroupEvents, GroupMembersChange } from './events.ts'
import {
  addressingOf,
  adminsOf,
  groupJidOf,
  learnParticipants,
  participantsOf,
  readGroup,
  readLinkedGroup,
  readMembers,
  readSettings
} from './group.ts'

const MAX_GROUPS = 256
/** Where the number of the current epoch is stored, next to the groups. */
const EPOCH = 'epoch'

const MEMBER_CHANGES: Record<string, GroupMembersChange['type'] | undefined> = {
  add: 'added',
  created_membership_requests: 'requested',
  demote: 'demoted',
  leave: 'left',
  promote: 'promoted',
  remove: 'removed',
  revoked_membership_requests: 'requestCancelled'
}

interface StoredRoster extends GroupRoster {
  addressing: Addressing
  /** The rosters of other epochs may have missed a change. */
  epoch: number
}

export interface GroupDirectoryHost {
  names: WireNames
  emit: Emit<GroupEvents>
}

/** Sends a request about a group, or to the service of groups if `to` is its address. */
export async function askGroups(
  link: Pick<Link, 'ask'>,
  type: 'get' | 'set',
  to: string,
  content: BinaryNode
): Promise<BinaryNode> {
  return link.ask({ xmlns: 'w:g2', type, to, content: [content] })
}

/**
 * Knows who is in each group, because every member needs the key to read what this account writes.
 * It asks once for each group, and from then on it follows the changes that WhatsApp notifies. Those
 * that happen while the client is away arrive when it comes back, so what is stored is still good.
 */
export class GroupDirectory implements Roster, StanzaHandler {
  readonly ordered = true
  private readonly link: Link
  private readonly host: GroupDirectoryHost
  private readonly rosters: Records<StoredRoster>
  private readonly loading = new Map<string, Promise<GroupRoster>>()
  private epoch = 0

  constructor(link: Link, host: GroupDirectoryHost) {
    this.link = link
    this.host = host
    this.rosters = link.storage.records('group', MAX_GROUPS, {
      restore: bytes => JSON.parse(bytes.toString()) as StoredRoster,
      serialize: roster => Buffer.from(JSON.stringify(roster))
    })
  }

  /** Reads what the previous process left. */
  async load(): Promise<void> {
    this.epoch = Number((await this.link.storage.read('group', EPOCH)) ?? 0)
  }

  of(group: string): Promise<GroupRoster> {
    const known = this.known(group)
    if (known) return Promise.resolve(known)
    const current = this.loading.get(group)
    if (current) return current
    const loading = this.recall(group)
      .then(stored => stored ?? this.refresh(group))
      .catch((cause: unknown) => {
        if (!(cause instanceof QueryError)) throw cause
        throw new ArgoticError('SEND_FAILED', `This account cannot write in ${group}`, { cause })
      })
      .finally(() => this.loading.delete(group))
    this.loading.set(group, loading)
    return loading
  }

  async refresh(group: string): Promise<GroupRoster> {
    return this.remember(await this.fetch(group))
  }

  forget(group: string): void {
    this.rosters.delete(group)
  }

  /** Changes may have been missed, also in the groups that are only in the store. */
  clear(): void {
    this.epoch++
    this.link.storage.journal.put('group', EPOCH, Buffer.from(String(this.epoch)))
  }

  /** By default, this account. */
  async isAdmin(group: string, person = this.link.account.jid): Promise<boolean> {
    const { addresses } = this.link
    const { admins } = await this.of(group)
    await addresses.load([person, ...admins])
    const wanted = addresses.signalAddress(toUserJid(person))
    return admins.some(admin => addresses.signalAddress(toUserJid(admin)) === wanted)
  }

  /** What WhatsApp says about a group. */
  async fetch(group: string): Promise<BinaryNode> {
    const query = node('query', { request: 'interactive' })
    const description = findChild(await askGroups(this.link, 'get', group, query), 'group')
    if (!description) throw new ArgoticError('QUERY_FAILED', `WhatsApp did not describe ${group}`)
    return description
  }

  /** Keeps what is needed to write in a group. */
  async remember(description: BinaryNode): Promise<GroupRoster> {
    await learnParticipants(description, this.link.addresses)
    const group = groupJidOf(description)
    const addressing = addressingOf(description)
    const roster = {
      members: participantsOf(description),
      admins: adminsOf(description),
      expiresIn: readSettings(childrenOf(description)).expiresIn ?? 0,
      isAnnouncements: findChild(description, 'default_sub_group') !== undefined,
      addressing,
      epoch: this.epoch
    }
    this.host.names.learn(group, addressing)
    this.rosters.set(group, roster)
    return roster
  }

  async process(notice: BinaryNode): Promise<void> {
    const { addresses } = this.link
    const { from = '', participant, participant_pn: phone, participant_lid: lid, t } = notice.attrs
    const other = phone ?? lid
    await addresses.load([participant, other].filter(jid => jid !== undefined))
    addresses.learn(participant, other)
    addresses.learnUsername(participant, notice.attrs.participant_username)
    const event = {
      group: from,
      author: participant ? personOf(addresses, participant, notice.attrs.notify) : undefined,
      timestamp: new Date(Number(t) * 1000)
    }
    for (const change of childrenOf(notice)) {
      const details = await this.read(change, from, participant)
      if (details) this.host.emit('group', { ...event, ...details } as GroupChange)
    }
  }

  private async read(
    change: BinaryNode,
    group: string,
    author: string | undefined
  ): Promise<Partial<GroupChange> | undefined> {
    const membersChange = MEMBER_CHANGES[change.tag]
    if (membersChange) return this.readMembersChange(change, membersChange, group, author)
    switch (change.tag) {
      case 'create': {
        const description = findChild(change, 'group')
        if (!description) return undefined
        await this.remember(description)
        return { type: 'joined', info: await readGroup(description, this.link.addresses) }
      }
      case 'subject':
        return { type: 'updated', changes: { subject: change.attrs.subject ?? '' } }
      case 'description': {
        const description = textOf(findChild(change, 'body')) ?? ''
        return { type: 'updated', changes: { description } }
      }
      case 'invite':
        return { type: 'inviteChanged', code: change.attrs.code ?? '' }
      case 'link':
      case 'unlink':
        return {
          type: change.tag === 'link' ? 'linked' : 'unlinked',
          groups: filterChildren(change, 'group').map(readLinkedGroup)
        }
      case 'delete':
        this.forget(group)
        return { type: 'deleted' }
    }
    const changes = readSettings([change])
    if (Object.keys(changes).length === 0) return undefined
    await this.rosters.load([group])
    this.update(group, { expiresIn: changes.expiresIn })
    return { type: 'updated', changes }
  }

  private async readMembersChange(
    change: BinaryNode,
    type: GroupMembersChange['type'],
    group: string,
    author: string | undefined
  ): Promise<Partial<GroupMembersChange>> {
    const { addresses } = this.link
    await learnParticipants(change, addresses)
    // A change of a group that is only in the store has to reach it there.
    await this.rosters.load([group])
    const people = participantsOf(change)
    if (type === 'added') this.add(group, people)
    if (type === 'removed' || type === 'left') this.remove(group, people)
    if (type === 'promoted') this.promote(group, people)
    if (type === 'demoted') this.demote(group, people)
    const addressOf = (jid: string) => addresses.signalAddress(toUserJid(jid))
    const alone = people.length === 1 && author && addressOf(people[0]) === addressOf(author)
    const members = readMembers(change, addresses).map(({ role: _, ...person }) => person)
    return { type: type === 'removed' && alone ? 'left' : type, members }
  }

  private add(group: string, people: readonly string[]): void {
    const members = this.known(group)?.members
    if (members) this.update(group, { members: [...new Set([...members, ...people])] })
  }

  private promote(group: string, people: readonly string[]): void {
    const admins = this.known(group)?.admins
    if (admins) this.update(group, { admins: [...new Set([...admins, ...people])] })
  }

  private demote(group: string, people: readonly string[]): void {
    const admins = this.known(group)?.admins
    if (!admins) return
    const left = admins.filter(admin => !people.includes(admin))
    // Somebody was named in another way.
    if (left.length !== admins.length - people.length) this.forget(group)
    else this.update(group, { admins: left })
  }

  private remove(group: string, people: readonly string[]): void {
    const { members, admins = [] } = this.known(group) ?? {}
    if (!members) return
    const { account } = this.link
    const left = members.filter(member => !people.includes(member))
    // Somebody was named in another way, or this account is out and will not be told anything else.
    const isLost = left.length !== members.length - people.length
    if (isLost || people.some(person => isOwn(person, account))) this.forget(group)
    else this.update(group, { members: left, admins: admins.filter(jid => !people.includes(jid)) })
  }

  private update(group: string, changes: Partial<GroupRoster>): void {
    const roster = this.known(group)
    if (!roster) return
    const { members = roster.members, admins = roster.admins } = changes
    const { expiresIn = roster.expiresIn } = changes
    this.rosters.set(group, { ...roster, members, admins, expiresIn })
  }

  private known(group: string): StoredRoster | undefined {
    const roster = this.rosters.get(group)
    return roster?.epoch === this.epoch ? roster : undefined
  }

  /** What was known about a group before the process started. */
  private async recall(group: string): Promise<GroupRoster | undefined> {
    await this.rosters.load([group])
    const roster = this.known(group)
    if (!roster) return undefined
    this.host.names.learn(group, roster.addressing)
    await this.link.addresses.load(roster.members)
    return roster
  }
}
