import { GROUP_SERVER_JID, toJid } from '../binary/jid.ts'
import { childrenOf, filterChildren, findChild, node, type BinaryNode } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import type { Link } from '../messages/link.ts'
import { createMessageId } from '../messages/outbox.ts'
import { personOf, type Person } from '../messages/person.ts'
import type { TrustTokens } from '../messages/trust-tokens.ts'
import { identify } from '../session/identity.ts'
import { joinWaits } from '../store/waits.ts'
import { askGroups, type GroupDirectory } from './directory.ts'
import {
  groupJidOf,
  learnParticipants,
  readGroup,
  type GroupInfo,
  type GroupSettings
} from './group.ts'

const INVITE_LINK = 'https://chat.whatsapp.com/'

export interface GroupChanges extends GroupSettings {
  subject?: string
  /** An empty text deletes it. */
  description?: string
}

export interface NewGroupOptions extends GroupSettings {
  description?: string
  /** Community in which the group is created. */
  community?: string
}

/** What happened with one of the people of a request. */
export interface MemberResult {
  person: Person
  /** Undefined if it was done. 403 usually means that their privacy settings do not allow it. */
  error: number | undefined
  /** Somebody who cannot be added can still accept this invitation, sent as a message. */
  invite: { code: string; expiresAt: Date } | undefined
}

export interface JoinRequest {
  person: Person
  requestedAt: Date | undefined
}

type MemberAction = 'add' | 'demote' | 'promote' | 'remove'

/** Everything that can be done with groups, apart from writing in them. */
export class Groups {
  private readonly link: Link
  private readonly directory: GroupDirectory
  private readonly tokens: TrustTokens

  /** @internal */
  constructor(link: Link, directory: GroupDirectory, tokens: TrustTokens) {
    this.link = link
    this.directory = directory
    this.tokens = tokens
  }

  /** This account becomes the owner. Whoever cannot be added is missing from `members`. */
  async create(
    subject: string,
    members: readonly string[],
    options: NewGroupOptions = {}
  ): Promise<GroupInfo> {
    const { community, description, onlyAdminsAdd = false, approveMembers = false } = options
    const content = [
      ...(await this.introduce(members)),
      ...changeNodes({
        description,
        onlyAdminsAdd,
        approveMembers,
        // A new group has these turned off, and does not understand that it is said.
        onlyAdminsSend: options.onlyAdminsSend || undefined,
        onlyAdminsEdit: options.onlyAdminsEdit || undefined,
        expiresIn: options.expiresIn || undefined
      }),
      ...(community ? [node('linked_parent', { jid: community })] : [])
    ]
    const request = node('create', { subject }, content)
    const answer = await askGroups(this.link, 'set', GROUP_SERVER_JID, request)
    const created = findChild(answer, 'group')
    if (!created) throw new ArgoticError('QUERY_FAILED', 'WhatsApp did not describe the group')
    await this.directory.remember(created)
    const group = await readGroup(created, this.link.addresses)
    // The answer has the identifier of the description, but not its text.
    return { ...group, description: description || undefined }
  }

  /** Asks WhatsApp for the current state of a group. */
  async get(group: string): Promise<GroupInfo> {
    const description = await this.directory.fetch(group)
    await this.directory.remember(description)
    return readGroup(description, this.link.addresses)
  }

  /**
   * Whether somebody is an administrator of the group. By default, this account. It does not ask
   * WhatsApp if the group is already known.
   */
  isAdmin(group: string, person?: string): Promise<boolean> {
    return this.directory.isAdmin(group, person && toJid(person))
  }

  /** Every group that this account is in, communities included. */
  async list(): Promise<GroupInfo[]> {
    const request = node('participating', {}, [node('participants'), node('description')])
    const answer = await askGroups(this.link, 'get', GROUP_SERVER_JID, request)
    const groups: GroupInfo[] = []
    for (const description of filterChildren(findChild(answer, 'groups'), 'group')) {
      await this.directory.remember(description)
      groups.push(await readGroup(description, this.link.addresses))
    }
    return groups
  }

  async update(group: string, changes: GroupChanges): Promise<void> {
    const previous =
      changes.description === undefined
        ? undefined
        : findChild(await this.directory.fetch(group), 'description')?.attrs.id
    for (const change of changeNodes(changes, previous)) {
      await askGroups(this.link, 'set', group, change)
    }
  }

  add(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.changeMembers(group, people, 'add')
  }

  remove(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.changeMembers(group, people, 'remove')
  }

  /** Makes them administrators. */
  promote(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.changeMembers(group, people, 'promote')
  }

  demote(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.changeMembers(group, people, 'demote')
  }

  async leave(group: string): Promise<void> {
    const request = node('leave', {}, [node('group', { id: group })])
    await askGroups(this.link, 'set', GROUP_SERVER_JID, request)
    this.directory.forget(group)
  }

  /** The link with which anybody can join. Only administrators can see it. */
  inviteLink(group: string): Promise<string> {
    return this.requestLink(group, 'get')
  }

  /** Replaces the link, so that the previous one stops working. */
  revokeInviteLink(group: string): Promise<string> {
    return this.requestLink(group, 'set')
  }

  /** What a link leads to, without joining. */
  async preview(link: string): Promise<GroupInfo> {
    const request = node('invite', { code: codeOf(link) })
    const answer = await askGroups(this.link, 'get', GROUP_SERVER_JID, request)
    const description = findChild(answer, 'group')
    if (!description) throw new ArgoticError('QUERY_FAILED', 'WhatsApp did not describe the group')
    return readGroup(description, this.link.addresses)
  }

  /** `pending` means that an administrator has to accept the request. */
  async join(link: string): Promise<{ group: string; pending: boolean }> {
    const request = node('invite', { code: codeOf(link) })
    const answer = await askGroups(this.link, 'set', GROUP_SERVER_JID, request)
    const pending = findChild(answer, 'membership_approval_request')
    const joined = pending ?? findChild(answer, 'group')
    if (!joined) throw new ArgoticError('QUERY_FAILED', 'WhatsApp did not say which group it is')
    return { group: groupJidOf(joined), pending: pending !== undefined }
  }

  /** Accepts the invitation that somebody sent in a message. */
  async acceptInvite(
    invite: { group: string; code: string; expiresAt: Date | undefined },
    sender: string
  ): Promise<void> {
    const { group, code, expiresAt } = invite
    const expiration = String(Math.floor((expiresAt?.getTime() ?? 0) / 1000))
    await askGroups(this.link, 'set', group, node('accept', { code, expiration, admin: sender }))
  }

  /** People waiting for an administrator to let them in. */
  async requests(group: string): Promise<JoinRequest[]> {
    const { addresses } = this.link
    const request = node('membership_approval_requests')
    const answer = await askGroups(this.link, 'get', group, request)
    const people = childrenOf(findChild(answer, 'membership_approval_requests'))
    await addresses.load(people.map(({ attrs }) => attrs.jid ?? ''))
    return people.map(({ attrs }) => {
      const { jid = '', phone_number: phone, request_time: time, username } = attrs
      addresses.learn(jid, phone)
      addresses.learnUsername(jid, username)
      const requestedAt = time ? new Date(Number(time) * 1000) : undefined
      return { person: personOf(addresses, jid), requestedAt }
    })
  }

  approve(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.resolveRequests(group, people, 'approve')
  }

  reject(group: string, people: readonly string[]): Promise<MemberResult[]> {
    return this.resolveRequests(group, people, 'reject')
  }

  private async changeMembers(
    group: string,
    people: readonly string[],
    action: MemberAction
  ): Promise<MemberResult[]> {
    const participants =
      action === 'add' ? await this.introduce(people) : await this.nameMembers(people)
    const answer = await askGroups(this.link, 'set', group, node(action, {}, participants))
    return this.readResults(findChild(answer, action))
  }

  private async resolveRequests(
    group: string,
    people: readonly string[],
    action: 'approve' | 'reject'
  ): Promise<MemberResult[]> {
    const content = [node(action, {}, await this.nameNewcomers(people))]
    const request = node('membership_requests_action', {}, content)
    const answer = await askGroups(this.link, 'set', group, request)
    return this.readResults(findChild(findChild(answer, 'membership_requests_action'), action))
  }

  private async readResults(answer: BinaryNode | undefined): Promise<MemberResult[]> {
    const { addresses } = this.link
    await learnParticipants(answer, addresses)
    return filterChildren(answer, 'participant').map(participant => {
      const { jid = '', error } = participant.attrs
      const { code, expiration } = findChild(participant, 'add_request')?.attrs ?? {}
      return {
        person: personOf(addresses, jid),
        error: error ? Number(error) : undefined,
        invite: code ? { code, expiresAt: new Date(Number(expiration) * 1000) } : undefined
      }
    })
  }

  private async nameMembers(people: readonly string[]): Promise<BinaryNode[]> {
    const { addresses } = this.link
    const jids = people.map(toJid)
    await addresses.load(jids)
    return jids.map(jid => node('participant', { jid: addresses.lidOf(jid) ?? jid }))
  }

  /** Names people who are not in the group yet. */
  private async nameNewcomers(people: readonly string[]): Promise<BinaryNode[]> {
    const { addresses, ask } = this.link
    return (await identify(people, addresses, ask)).map(({ jid, phone, username }) =>
      node('participant', { jid, phone_number: phone === jid ? undefined : phone, username })
    )
  }

  /** People can require whoever adds them to a group to be somebody they know. */
  private async introduce(people: readonly string[]): Promise<BinaryNode[]> {
    const participants = await this.nameNewcomers(people)
    await joinWaits(participants.map(({ attrs }) => this.tokens.loadPerson(attrs.jid!)))
    return participants.map(({ tag, attrs }) => {
      const token = this.tokens.tokenOf(attrs.jid!)
      return node(tag, attrs, token && [node('privacy', {}, token)])
    })
  }

  private async requestLink(group: string, type: 'get' | 'set'): Promise<string> {
    const answer = await askGroups(this.link, type, group, node('invite'))
    return INVITE_LINK + (findChild(answer, 'invite')?.attrs.code ?? '')
  }
}

/** Each change is a request of its own, except when the group is created. */
export function changeNodes(changes: GroupChanges, previousDescription?: string): BinaryNode[] {
  const { subject, description, onlyAdminsSend, onlyAdminsEdit, onlyAdminsAdd } = changes
  const { approveMembers, expiresIn } = changes
  const nodes: BinaryNode[] = []
  if (subject !== undefined) nodes.push(node('subject', {}, subject))
  if (description !== undefined) nodes.push(descriptionNode(description, previousDescription))
  if (onlyAdminsSend !== undefined) {
    nodes.push(node(onlyAdminsSend ? 'announcement' : 'not_announcement'))
  }
  if (onlyAdminsEdit !== undefined) nodes.push(node(onlyAdminsEdit ? 'locked' : 'unlocked'))
  if (onlyAdminsAdd !== undefined) {
    nodes.push(node('member_add_mode', {}, onlyAdminsAdd ? 'admin_add' : 'all_member_add'))
  }
  if (approveMembers !== undefined) {
    const mode = node('group_join', { state: approveMembers ? 'on' : 'off' })
    nodes.push(node('membership_approval_mode', {}, [mode]))
  }
  if (expiresIn !== undefined) {
    nodes.push(
      expiresIn === 0
        ? node('not_ephemeral')
        : node('ephemeral', { expiration: String(expiresIn), trigger: '1' })
    )
  }
  return nodes
}

/** WhatsApp only accepts the change if it says which description it replaces. */
function descriptionNode(text: string, prev: string | undefined): BinaryNode {
  const id = createMessageId()
  return text === ''
    ? node('description', { id, prev, delete: 'true' })
    : node('description', { id, prev }, [node('body', {}, text)])
}

function codeOf(link: string): string {
  const [code] = link
    .trim()
    .replace(/^(https?:\/\/)?chat\.whatsapp\.com\/(invite\/)?/, '')
    .split('?')
  if (!/^\w+$/.test(code)) {
    throw new ArgoticError('INVALID_ARGUMENT', `"${link}" is not a link to a group`)
  }
  return code
}
