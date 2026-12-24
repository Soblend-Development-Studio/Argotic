import { UPDATE_ABOUT } from '../account/profile.ts'
import { childrenOf, findChild, node, textOf, type BinaryNode } from '../binary/node.ts'
import { QueryId } from '../channels/channels.ts'
import { updateAbout } from './account-service.ts'
import { describePost, type MockChannel } from './channel.ts'
import type { MockPhone } from './phone.ts'
import { ServiceError, type Service } from './services.ts'
import type { Directory } from './switchboard.ts'

export interface ChannelRegistry extends Directory {
  readonly allChannels: Iterable<MockChannel>
  channel(name: string, owner: MockPhone, options?: { description?: string }): MockChannel
  removeChannel(channel: MockChannel): void
  /** Tells every client of a person something that happened outside of any message. */
  notifyMex(phone: MockPhone, operation: string, data: object): void
}

interface Variables {
  newsletter_id?: string
  user_id?: string
  input?: {
    key?: string
    newsletter_id?: string
    name?: string
    description?: string
    value?: string
    text?: string | null
  }
  updates?: { name?: string; description?: string }
}

/** Answers the queries that are GraphQL: the ones about channels, and a few more. */
export function mexService(registry: ChannelRegistry): Service {
  return (request, { phone }) => {
    const query = findChild(request, 'query')
    const { variables } = JSON.parse(textOf(query) ?? '{}') as { variables: Variables }
    let answer: object
    try {
      answer = { data: answerMex(registry, query?.attrs.query_id ?? '', variables, phone) }
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      const { status, message } = error
      answer = { data: null, errors: [{ message, extensions: { error_code: status } }] }
    }
    return [node('result', {}, JSON.stringify(answer))]
  }
}

function answerMex(
  registry: ChannelRegistry,
  queryId: string,
  { newsletter_id, user_id, input = {}, updates }: Variables,
  phone: MockPhone
): object | undefined {
  if (queryId === UPDATE_ABOUT) return updateAbout(phone, input)
  if (queryId === QueryId.List) {
    const own = [...registry.allChannels].filter(
      ({ followers, admins }) => followers.has(phone) || admins.has(phone)
    )
    return { xwa2_newsletter_subscribed: own.map(channel => channel.describe(phone)) }
  }
  if (queryId === QueryId.Create) {
    const { name = '', description } = input
    const channel = registry.channel(name, phone, { description })
    return { xwa2_newsletter_create: channel.describe(phone) }
  }
  const wanted = newsletter_id ?? input.newsletter_id ?? input.key
  const channel = [...registry.allChannels].find(
    ({ jid, invite }) => jid === wanted || invite === wanted
  )
  if (queryId === QueryId.Get) return { xwa2_newsletter: channel?.describe(phone) ?? null }
  if (!channel) throw new ServiceError(404, 'not found')

  const person = user_id === undefined ? undefined : registry.findPhone(user_id)
  switch (queryId) {
    case QueryId.Join:
      channel.followers.add(phone)
      registry.notifyMex(phone, 'NotificationNewsletterJoin', {
        xwa2_notify_newsletter_on_join: channel.describe(phone)
      })
      return undefined
    case QueryId.Leave:
      channel.followers.delete(phone)
      registry.notifyMex(phone, 'NotificationNewsletterLeave', {
        xwa2_notify_newsletter_on_leave: { id: channel.jid, role: 'GUEST' }
      })
      return undefined
    case QueryId.UpdateSetting:
      channel.muted[input.value === 'ON' ? 'add' : 'delete'](phone)
      registry.notifyMex(phone, 'NotificationNewsletterUserSettingChange', {
        xwa2_notify_newsletter_on_mute_change: { id: channel.jid, mute: input.value }
      })
      return undefined
    case QueryId.AcceptInvite:
      if (!channel.invited.delete(phone)) throw new ServiceError(403, 'forbidden')
      channel.admins.add(phone)
      return undefined
  }

  if (!channel.admins.has(phone)) throw new ServiceError(403, 'forbidden')
  switch (queryId) {
    case QueryId.Update:
      channel.name = updates?.name ?? channel.name
      channel.description = updates?.description ?? channel.description
      for (const follower of channel.followers) {
        registry.notifyMex(follower, 'NotificationNewsletterUpdate', {
          xwa2_notify_newsletter_on_metadata_update: { id: channel.jid }
        })
      }
      return undefined
    case QueryId.Delete:
      registry.removeChannel(channel)
      return undefined
    case QueryId.Followers: {
      const people = new Set([...channel.admins, ...channel.followers])
      const edges = [...people].map(member => ({
        node: { id: member.lid, pn: member.jid, display_name: member.name },
        role: channel.describe(member).viewer_metadata?.role,
        follow_time: '1700000000'
      }))
      return { xwa2_newsletter_followers: { followers: { edges } } }
    }
  }

  if (!person) throw new ServiceError(404, 'not found')
  switch (queryId) {
    case QueryId.Invite:
      channel.invited.add(person)
      return undefined
    case QueryId.RevokeInvite:
      channel.invited.delete(person)
      return undefined
    case QueryId.Demote:
      channel.admins.delete(person)
      return undefined
    case QueryId.Transfer:
      if (!channel.admins.has(person)) throw new ServiceError(403, 'forbidden')
      channel.owner = person
      return undefined
    default:
      throw new ServiceError(400, 'unknown query')
  }
}

/** What clients ask about the posts of a channel. */
export function newsletterService(registry: ChannelRegistry): Service {
  return (request, { phone, device }) => {
    const [action] = childrenOf(request)
    const jid = action.attrs.jid ?? request.attrs.to
    const channel = [...registry.allChannels].find(candidate => candidate.jid === jid)
    if (!channel) throw new ServiceError(404, 'item-not-found')
    if (action.tag === 'live_updates') {
      return [node('live_updates', { duration: String(channel.watch(device ?? phone)) })]
    }
    return [listPosts(channel, action)]
  }
}

function listPosts(channel: MockChannel, { attrs: { count, before } }: BinaryNode): BinaryNode {
  const posts = channel.posts
    .filter(({ serverId }) => before === undefined || serverId < Number(before))
    .slice(-Number(count))
  const list = posts.map(post => describePost(post, { withContent: true }))
  return node('messages', { jid: channel.jid, t: '1700000000' }, list)
}
