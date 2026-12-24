import { isGroup, isLid } from '../binary/jid.ts'
import {
  childrenOf,
  filterChildren,
  findChild,
  node,
  textOf,
  type BinaryNode,
  type NodeContent
} from '../binary/node.ts'
import { groupJidOf, participantsOf, readSettings } from '../groups/group.ts'
import type { MockGroup, MockGroupOptions } from './group.ts'
import type { MockPhone } from './phone.ts'
import { ServiceError, type Service } from './services.ts'
import type { Directory } from './switchboard.ts'

export interface GroupRegistry extends Directory {
  readonly allGroups: Iterable<MockGroup>
  group(subject: string, members: Iterable<MockPhone>, options?: MockGroupOptions): MockGroup
}

/** What clients can ask about groups. */
export function groupService(registry: GroupRegistry): Service {
  return (request, { phone }) => {
    const [action] = childrenOf(request)
    const to = request.attrs.to!
    if (!isGroup(to) || to.startsWith('@')) return answerServer(registry, action, request, phone)
    const group = registry.findGroup(to)
    if (!group) throw new ServiceError(404, 'item-not-found')
    return answerGroup(registry, group, action, request, phone)
  }
}

/** Requests that are not about one group. */
function answerServer(
  registry: GroupRegistry,
  action: BinaryNode,
  { attrs: { type } }: BinaryNode,
  phone: MockPhone
): NodeContent {
  switch (action.tag) {
    case 'create':
      return [createGroup(registry, action, phone).describe({ withText: false })]
    case 'participating': {
      const groups = [...registry.allGroups].filter(({ members }) => members.has(phone))
      return [
        node(
          'groups',
          {},
          groups.map(group => group.describe())
        )
      ]
    }
    case 'leave':
      for (const left of childrenOf(action)) {
        registry.findGroup(groupJidOf(left))?.remove([phone], phone)
      }
      return [node('leave')]
    case 'invite': {
      const { code } = action.attrs
      const group = [...registry.allGroups].find(({ inviteCode }) => inviteCode === code)
      if (!group) throw new ServiceError(406, 'not-acceptable')
      if (type === 'get') return [group.describe({ withMembers: false })]
      if (group.settings.approveMembers) {
        group.requestToJoin(phone)
        return [node('membership_approval_request', { jid: group.jid })]
      }
      group.add([phone], phone)
      return [node('group', { jid: group.jid })]
    }
    default:
      throw new ServiceError(400, 'bad-request')
  }
}

/** WhatsApp takes nobody into a group by private identifier alone. */
function requireNames(newcomers: BinaryNode): void {
  for (const { attrs } of filterChildren(newcomers, 'participant')) {
    const { jid = '', phone_number: phone, username } = attrs
    if (isLid(jid) && !phone && !username) throw new ServiceError(400, 'bad-request')
  }
}

function createGroup(registry: GroupRegistry, request: BinaryNode, owner: MockPhone): MockGroup {
  requireNames(request)
  const { subject = '' } = request.attrs
  const people = participantsOf(request)
    .map(jid => registry.findPhone(jid))
    .filter(phone => phone?.privacy.get('groupadd') === 'all')
    .filter(phone => phone !== undefined)
  const parent = findChild(request, 'linked_parent')?.attrs.jid
  const isCommunity = findChild(request, 'parent') !== undefined
  const group = registry.group(subject, [owner, ...people], {
    description: textOf(findChild(findChild(request, 'description'), 'body')),
    settings: readSettings(childrenOf(request)),
    community: parent ? registry.findGroup(parent) : undefined,
    isCommunity
  })
  if (isCommunity) {
    registry.group(subject, [owner], { community: group, isAnnouncements: true })
  }
  group.notify(node('create', {}, [group.describe()]), owner)
  return group
}

function answerGroup(
  registry: GroupRegistry,
  group: MockGroup,
  action: BinaryNode,
  { attrs: { type } }: BinaryNode,
  phone: MockPhone
): NodeContent {
  if (action.tag === 'accept') {
    if (action.attrs.code !== group.inviteCode) throw new ServiceError(406, 'not-acceptable')
    group.add([phone], phone)
    return [node('group', { jid: group.jid })]
  }
  if (!group.members.has(phone)) throw new ServiceError(403, 'forbidden')
  if (action.tag === 'query') return [group.describe()]
  if (action.tag === 'sub_groups') {
    const linked = [...registry.allGroups].filter(({ community }) => community === group)
    return [
      node(
        'sub_groups',
        {},
        linked.map(({ jid, subject, isAnnouncements }) =>
          node('group', { id: jid, subject }, isAnnouncements ? [node('default_sub_group')] : [])
        )
      )
    ]
  }
  if (action.tag === 'linked_groups_participants') {
    const linked = [...registry.allGroups].filter(({ community }) => community === group)
    const people = new Set(linked.flatMap(({ members }) => [...members]))
    return [node(action.tag, {}, group.participants(people))]
  }
  if (!group.admins.has(phone)) throw new ServiceError(403, 'forbidden')
  return answerAdmin(registry, group, action, type === 'set', phone)
}

function answerAdmin(
  registry: GroupRegistry,
  group: MockGroup,
  action: BinaryNode,
  isChange: boolean,
  phone: MockPhone
): NodeContent {
  switch (action.tag) {
    case 'add':
    case 'demote':
    case 'promote':
    case 'remove':
      return [changeMembers(registry, group, action, phone)]
    case 'subject':
      group.rename(textOf(action) ?? '', phone)
      return undefined
    case 'description':
      if (action.attrs.prev !== group.description?.id) throw new ServiceError(409, 'conflict')
      group.describeAs(textOf(findChild(action, 'body')) ?? '', phone)
      return undefined
    case 'invite':
      if (isChange) group.renewInvite(phone)
      return [node('invite', { code: group.inviteCode })]
    case 'membership_approval_requests': {
      const waiting = group.participants(group.requests).map(({ attrs }) => {
        const { jid, phone_number, username } = attrs
        const names = { jid, phone_number, username }
        return node('membership_approval_request', { ...names, request_time: '1700000000' })
      })
      return [node(action.tag, {}, waiting)]
    }
    case 'membership_requests_action':
      return [
        node(action.tag, {}, [resolveRequests(registry, group, childrenOf(action)[0], phone)])
      ]
    case 'links':
    case 'unlink': {
      const isLink = action.tag === 'links'
      for (const { attrs } of filterChildren(isLink ? childrenOf(action)[0] : action, 'group')) {
        const linked = registry.findGroup(attrs.jid ?? '')
        if (linked) linked.community = isLink ? group : undefined
      }
      return undefined
    }
    case 'delete_parent':
      group.delete(phone)
      return undefined
    default: {
      const settings = readSettings([action])
      if (Object.keys(settings).length === 0) throw new ServiceError(400, 'bad-request')
      group.change(settings, phone)
      return undefined
    }
  }
}

function changeMembers(
  registry: GroupRegistry,
  group: MockGroup,
  action: BinaryNode,
  by: MockPhone
): BinaryNode {
  if (action.tag === 'add') requireNames(action)
  const done: MockPhone[] = []
  const answers = participantsOf(action).map(jid => {
    const phone = registry.findPhone(jid)
    if (!phone) return node('participant', { jid, error: '404' })
    const isAdding = action.tag === 'add'
    if (isAdding && group.members.has(phone)) return node('participant', { jid, error: '409' })
    if (!isAdding && !group.members.has(phone)) return node('participant', { jid, error: '404' })
    if (isAdding && phone.privacy.get('groupadd') !== 'all') {
      const invite = { code: group.inviteCode, expiration: '1900000000' }
      return node('participant', { jid, error: '403' }, [node('add_request', invite)])
    }
    done.push(phone)
    return node('participant', { jid, username: phone.username })
  })
  if (done.length > 0) group[action.tag as 'add'](done, by)
  return node(action.tag, {}, answers)
}

function resolveRequests(
  registry: GroupRegistry,
  group: MockGroup,
  decision: BinaryNode,
  by: MockPhone
): BinaryNode {
  requireNames(decision)
  const answers = participantsOf(decision).map(jid => {
    const phone = registry.findPhone(jid)
    if (!phone || !group.requests.delete(phone)) return node('participant', { jid, error: '404' })
    if (decision.tag === 'approve') group.add([phone], by)
    return node('participant', { jid })
  })
  return node(decision.tag, {}, answers)
}
