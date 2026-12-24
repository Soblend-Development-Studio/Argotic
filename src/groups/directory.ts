import { toUserJid } from '../binary/jid.ts'
import {
  childrenOf,
  filterChildren,
  findChild,
  node,
  textOf,
  type BinaryNode
} from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import type { WireNames } from '../messages/addressing.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import { isOwn } from '../messages/origin.ts'
import type { GroupRoster, Roster } from '../messages/outbox.ts'
import { personOf } from '../messages/person.ts'
import type { StanzaHandler } from '../session/session.ts'
import type { GroupChange, GroupEvents, GroupMembersChange } from './events.ts'
import {
  addressingOf,
  groupJidOf,
  learnParticipants,
  participantsOf,
  readGroup,
  readLinkedGroup,
  readMembers,
  readSettings
} from './group.ts'

const MAX_GROUPS = 256

const MEMBER_CHANGES: Record<string, GroupMembersChange['type'] | undefined> = {
  add: 'added',
  created_membership_requests: 'requested',
  demote: 'demoted',
  leave: 'left',
  promote: 'promoted',
  remove: 'removed',
  revoked_membership_requests: 'requestCancelled'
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
 * It asks once for each group, and from then on it follows the changes that WhatsApp notifies.
 */
export class GroupDirectory implements Roster, StanzaHandler {
  readonly ordered = true
  private readonly link: Link
  private readonly host: GroupDirectoryHost
  private readonly rosters = new BoundedMap<GroupRoster>(MAX_GROUPS)
  private readonly loading = new Map<string, Promise<GroupRoster>>()

  constructor(link: Link, host: GroupDirectoryHost) {
    this.link = link
    this.host = host
  }

  of(group: string): Promise<GroupRoster> {
    const known = this.rosters.get(group)
    if (known) return Promise.resolve(known)
    const current = this.loading.get(group)
    if (current) return current
    const loading = this.fetch(group)
      .then(description => this.remember(description))
      .catch((cause: unknown) => {
        if (!(cause instanceof QueryError)) throw cause
        throw new ArgoticError('SEND_FAILED', `This account cannot write in ${group}`, { cause })
      })
      .finally(() => this.loading.delete(group))
    this.loading.set(group, loading)
    return loading
  }

  forget(group: string): void {
    this.rosters.delete(group)
  }

  /** Changes may have been missed. */
  clear(): void {
    this.rosters.clear()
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
    const roster = {
      members: participantsOf(description),
      expiresIn: readSettings(childrenOf(description)).expiresIn ?? 0,
      isAnnouncements: findChild(description, 'default_sub_group') !== undefined
    }
    this.host.names.learn(group, addressingOf(description))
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
    const people = participantsOf(change)
    if (type === 'added') this.add(group, people)
    if (type === 'removed' || type === 'left') this.remove(group, people)
    const addressOf = (jid: string) => addresses.signalAddress(toUserJid(jid))
    const alone = people.length === 1 && author && addressOf(people[0]) === addressOf(author)
    const members = readMembers(change, addresses).map(({ role: _, ...person }) => person)
    return { type: type === 'removed' && alone ? 'left' : type, members }
  }

  private add(group: string, people: readonly string[]): void {
    const members = this.rosters.get(group)?.members
    if (members) this.update(group, { members: [...new Set([...members, ...people])] })
  }

  private remove(group: string, people: readonly string[]): void {
    const members = this.rosters.get(group)?.members
    if (!members) return
    const { account } = this.link
    const left = members.filter(member => !people.includes(member))
    // Somebody was named in another way, or this account is out and will not be told anything else.
    const isLost = left.length !== members.length - people.length
    if (isLost || people.some(person => isOwn(person, account))) this.forget(group)
    else this.update(group, { members: left })
  }

  private update(group: string, changes: Partial<GroupRoster>): void {
    const roster = this.rosters.get(group)
    if (!roster) return
    const { members = roster.members, expiresIn = roster.expiresIn } = changes
    this.rosters.set(group, { ...roster, members, expiresIn })
  }
}
