import { GROUP_SERVER_JID } from '../binary/jid.ts'
import { childrenOf, filterChildren, findChild, textOf, type BinaryNode } from '../binary/node.ts'
import type { Addressing } from '../messages/addressing.ts'
import { personOf, type Person } from '../messages/person.ts'
import type { AddressBook } from '../session/addresses.ts'

export interface GroupMember extends Person {
  role: 'admin' | 'member' | 'owner'
}

export interface GroupSettings {
  /** Only administrators can write. */
  onlyAdminsSend?: boolean
  /** Only administrators can change the subject, the description, the picture and the timer. */
  onlyAdminsEdit?: boolean
  onlyAdminsAdd?: boolean
  /** An administrator has to accept whoever wants to join. */
  approveMembers?: boolean
  /** Seconds that messages last. Zero turns off disappearing messages. */
  expiresIn?: number
}

export interface GroupInfo extends Required<GroupSettings> {
  jid: string
  subject: string
  description: string | undefined
  /** Who created it, when WhatsApp says it. */
  owner: Person | undefined
  createdAt: Date | undefined
  /** Empty when the account is not in the group. */
  members: GroupMember[]
  size: number
  /** The community that it belongs to. */
  community: string | undefined
  /** It is a community, which nobody can write to. */
  isCommunity: boolean
  /** The group where the administrators of a community write to all of its members. */
  isAnnouncements: boolean
}

/** Name and address of a group that belongs to a community. */
export interface LinkedGroup {
  jid: string
  subject: string | undefined
  isAnnouncements: boolean
}

const ROLES: Record<string, GroupMember['role'] | undefined> = {
  admin: 'admin',
  superadmin: 'owner'
}

export function groupJidOf({ attrs }: BinaryNode): string {
  const id = attrs.jid ?? attrs.id ?? ''
  return id.includes('@') ? id : id + GROUP_SERVER_JID
}

export function addressingOf(group: BinaryNode): Addressing {
  const { addressing_mode: declared } = group.attrs
  if (declared === 'lid' || declared === 'pn') return declared
  // Groups created before private identifiers existed do not say it.
  return findChild(group, 'participant')?.attrs.jid?.endsWith('@lid') ? 'lid' : 'pn'
}

export function participantsOf(parent: BinaryNode | undefined): string[] {
  return filterChildren(parent, 'participant')
    .map(({ attrs }) => attrs.jid)
    .filter(jid => jid !== undefined)
}

export function adminsOf(parent: BinaryNode | undefined): string[] {
  return filterChildren(parent, 'participant').flatMap(({ attrs: { jid, type } }) =>
    jid !== undefined && ROLES[type ?? ''] ? [jid] : []
  )
}

/** Loads the people of a list of participants, and learns every identifier of each one. */
export async function learnParticipants(
  parent: BinaryNode | undefined,
  addresses: AddressBook
): Promise<void> {
  const participants = filterChildren(parent, 'participant')
  await addresses.load(
    participants.flatMap(({ attrs: { jid = '', lid, phone_number: phone } }) =>
      (lid ?? phone) ? [jid, (lid ?? phone)!] : [jid]
    )
  )
  for (const { attrs } of participants) {
    addresses.learn(attrs.jid, attrs.phone_number ?? attrs.lid)
    addresses.learnUsername(attrs.jid, attrs.username)
  }
}

export async function readGroup(group: BinaryNode, addresses: AddressBook): Promise<GroupInfo> {
  const { creator, creator_pn: creatorPhone, creation, subject = '', size } = group.attrs
  await learnParticipants(group, addresses)
  if (creator) {
    await addresses.load([creator])
    addresses.learn(creator, creatorPhone)
    addresses.learnUsername(creator, group.attrs.creator_username)
  }
  const members = readMembers(group, addresses)
  return {
    jid: groupJidOf(group),
    subject,
    description: textOf(findChild(findChild(group, 'description'), 'body')),
    owner: creator ? personOf(addresses, creator) : undefined,
    createdAt: creation ? new Date(Number(creation) * 1000) : undefined,
    members,
    size: size ? Number(size) : members.length,
    onlyAdminsSend: false,
    onlyAdminsEdit: false,
    onlyAdminsAdd: false,
    approveMembers: false,
    expiresIn: 0,
    ...readSettings(childrenOf(group)),
    community: findChild(group, 'linked_parent')?.attrs.jid,
    isCommunity: findChild(group, 'parent') !== undefined,
    isAnnouncements: findChild(group, 'default_sub_group') !== undefined
  }
}

export function readMembers(parent: BinaryNode, addresses: AddressBook): GroupMember[] {
  return filterChildren(parent, 'participant').map(({ attrs }) => ({
    ...personOf(addresses, attrs.jid ?? ''),
    role: ROLES[attrs.type ?? ''] ?? 'member'
  }))
}

/** The settings are written in the same way when they are described and when they change. */
export function readSettings(nodes: readonly BinaryNode[]): GroupSettings {
  const settings: GroupSettings = {}
  for (const setting of nodes) {
    switch (setting.tag) {
      case 'announcement':
      case 'not_announcement':
        settings.onlyAdminsSend = setting.tag === 'announcement'
        break
      case 'locked':
      case 'unlocked':
        settings.onlyAdminsEdit = setting.tag === 'locked'
        break
      case 'member_add_mode':
        settings.onlyAdminsAdd = textOf(setting) === 'admin_add'
        break
      case 'membership_approval_mode':
        settings.approveMembers = findChild(setting, 'group_join')?.attrs.state === 'on'
        break
      case 'ephemeral':
        settings.expiresIn = Number(setting.attrs.expiration ?? 0)
        break
      case 'not_ephemeral':
        settings.expiresIn = 0
        break
    }
  }
  return settings
}

export function readLinkedGroup(group: BinaryNode): LinkedGroup {
  return {
    jid: groupJidOf(group),
    subject: group.attrs.subject,
    isAnnouncements: findChild(group, 'default_sub_group') !== undefined
  }
}
