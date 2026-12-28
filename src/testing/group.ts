import { randomUUID } from 'node:crypto'
import { userOf } from '../binary/jid.ts'
import { node, type BinaryNode } from '../binary/node.ts'
import { randomBytes } from '../crypto/primitives.ts'
import type { GroupSettings } from '../groups/group.ts'
import { changeNodes } from '../groups/groups.ts'
import type { Addressing, WireNames } from '../messages/addressing.ts'
import type { Roster } from '../messages/outbox.ts'
import type { AddressBook } from '../session/addresses.ts'
import type { MockPhone } from './phone.ts'

export interface MockGroupOptions {
  /** Which identifier of its members the group shows. New groups use the private one. */
  addressing?: Addressing
  description?: string
  settings?: GroupSettings
  community?: MockGroup
  isCommunity?: boolean
  isAnnouncements?: boolean
}

export interface GroupHost {
  /** Tells the members that the group has another picture. */
  notifyPicture(group: MockGroup, author: MockPhone): void
  /** Tells something about a group to every device of these people. */
  notifyGroup(
    group: MockGroup,
    people: Iterable<MockPhone>,
    author: MockPhone | undefined,
    changes: BinaryNode[]
  ): void
}

/**
 * A group of the simulated server. Its methods notify every member, as if somebody had used
 * WhatsApp. Changing `members` directly does not, which is useful to test what happens then.
 */
export class MockGroup {
  readonly jid: string
  readonly addressing: Addressing
  /** The first one created the group. */
  readonly members: Set<MockPhone>
  readonly admins: Set<MockPhone>
  /** People waiting for an administrator to let them in. */
  readonly requests = new Set<MockPhone>()
  readonly owner: MockPhone
  readonly isCommunity: boolean
  readonly isAnnouncements: boolean
  community: MockGroup | undefined
  subject: string
  description: { id: string; text: string } | undefined
  settings: GroupSettings
  /** Identifier of the picture. */
  picture: string | undefined
  inviteCode = createCode()
  private readonly host: GroupHost
  private readonly createdAt = Math.floor(Date.now() / 1000)

  /** @internal */
  constructor(
    host: GroupHost,
    jid: string,
    subject: string,
    members: Iterable<MockPhone>,
    options: MockGroupOptions = {}
  ) {
    this.host = host
    this.jid = jid
    this.subject = subject
    this.members = new Set(members)
    const [owner] = this.members
    this.owner = owner
    this.admins = new Set([owner])
    const { addressing = 'lid', description, settings = {}, community } = options
    this.addressing = addressing
    this.description = description ? { id: randomUUID(), text: description } : undefined
    this.settings = settings
    this.community = community
    this.isCommunity = options.isCommunity ?? false
    this.isAnnouncements = options.isAnnouncements ?? false
  }

  /** @internal */
  get memberJids(): string[] {
    return [...this.members].map(({ jid, lid }) => (this.addressing === 'lid' ? lid : jid))
  }

  add(people: readonly MockPhone[], by?: MockPhone): void {
    const before = [...this.members]
    for (const phone of people) {
      this.members.add(phone)
      this.requests.delete(phone)
    }
    this.host.notifyGroup(this, before, by, [node('add', {}, this.participants(people))])
    this.host.notifyGroup(this, people, by, [node('create', {}, [this.describe()])])
  }

  /** Without anybody else, or by themselves, they leave the group. */
  remove(people: readonly MockPhone[], by?: MockPhone): void {
    const before = [...this.members]
    const change = node('remove', {}, this.participants(people))
    for (const phone of people) {
      this.members.delete(phone)
      this.admins.delete(phone)
    }
    this.host.notifyGroup(this, before, by ?? people[0], [change])
  }

  promote(people: readonly MockPhone[], by?: MockPhone): void {
    for (const phone of people) this.admins.add(phone)
    this.notify(node('promote', {}, this.participants(people)), by)
  }

  demote(people: readonly MockPhone[], by?: MockPhone): void {
    for (const phone of people) this.admins.delete(phone)
    this.notify(node('demote', {}, this.participants(people)), by)
  }

  /** Somebody opens the link of a group where an administrator has to accept them. */
  requestToJoin(phone: MockPhone): void {
    this.requests.add(phone)
    const attributes = { request_method: 'invite_link' }
    const change = node('created_membership_requests', attributes, this.participants([phone]))
    this.host.notifyGroup(this, this.admins, phone, [change])
  }

  rename(subject: string, by?: MockPhone): void {
    this.subject = subject
    this.notify(node('subject', { subject }), by)
  }

  /** An empty text deletes the description. */
  describeAs(text: string, by?: MockPhone): void {
    const id = randomUUID()
    this.description = text === '' ? undefined : { id, text }
    const content = text === '' ? node('delete') : node('body', {}, text)
    this.notify(node('description', { id }, [content]), by)
  }

  change(settings: GroupSettings, by?: MockPhone): void {
    this.settings = { ...this.settings, ...settings }
    for (const change of changeNodes(settings)) this.notify(change, by)
  }

  renewInvite(by?: MockPhone): void {
    this.inviteCode = createCode()
    this.notify(node('invite', { code: this.inviteCode }), by)
  }

  changePicture(isSet: boolean, by: MockPhone): void {
    this.picture = isSet ? String(Date.now()) : undefined
    this.host.notifyPicture(this, by)
  }

  delete(by?: MockPhone): void {
    this.notify(node('delete', {}), by)
    this.members.clear()
  }

  /**
   * Tells every member about a change that is already done.
   * @internal
   */
  notify(change: BinaryNode, by?: MockPhone): void {
    this.host.notifyGroup(this, this.members, by, [change])
  }

  /** @internal */
  participants(people: Iterable<MockPhone>): BinaryNode[] {
    return [...people].map(phone => {
      const { jid, lid, shownJid, username } = phone
      const byLid = this.addressing === 'lid'
      const names = byLid ? { jid: lid, phone_number: shownJid, username } : { jid, lid }
      return node('participant', { ...names, type: this.roleOf(phone) })
    })
  }

  /**
   * The group as the server describes it to its members.
   * @internal
   */
  describe({ withMembers = true, withText = true } = {}): BinaryNode {
    const { description, community, owner, settings } = this
    const byLid = this.addressing === 'lid'
    const body = withText && description ? [node('body', {}, description.text)] : undefined
    return node(
      'group',
      {
        id: userOf(this.jid),
        subject: this.subject,
        creation: String(this.createdAt),
        creator: byLid ? owner.lid : owner.jid,
        creator_pn: byLid ? owner.shownJid : undefined,
        creator_username: byLid ? owner.username : undefined,
        addressing_mode: this.addressing,
        size: String(this.members.size)
      },
      [
        ...(withMembers ? this.participants(this.members) : []),
        ...(description ? [node('description', { id: description.id }, body)] : []),
        ...changeNodes(settings).filter(({ tag }) => !/^(not_|un)/.test(tag)),
        ...(community ? [node('linked_parent', { jid: community.jid })] : []),
        ...(this.isCommunity ? [node('parent')] : []),
        ...(this.isAnnouncements ? [node('default_sub_group')] : [])
      ]
    )
  }

  private roleOf(phone: MockPhone): string | undefined {
    if (phone === this.owner) return 'superadmin'
    return this.admins.has(phone) ? 'admin' : undefined
  }
}

/** What phones know about the groups of the server, without asking for it over the network. */
export function rosterOf(
  server: { findGroup(jid: string): MockGroup | undefined },
  addresses: AddressBook,
  names: WireNames
): Roster {
  return {
    of: jid => {
      const group = server.findGroup(jid)
      if (group) names.learn(jid, group.addressing)
      for (const { lid, shownJid, username } of group?.members ?? []) {
        addresses.learn(lid, shownJid)
        addresses.learnUsername(lid, username)
      }
      return Promise.resolve({
        members: group?.memberJids ?? [],
        admins: Array.from(group?.admins ?? [], ({ lid }) => lid),
        expiresIn: group?.settings.expiresIn ?? 0,
        isAnnouncements: group?.isAnnouncements ?? false
      })
    },
    forget: () => undefined
  }
}

function createCode(): string {
  return randomBytes(16).toString('base64url').replace(/[-_]/g, 'x')
}
