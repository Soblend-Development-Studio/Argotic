import { isNewsletter, toJid } from '../binary/jid.ts'
import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { ArgoticError } from '../errors.ts'
import type { Announcer } from '../messages/announcer.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import type { Message as Post } from '../messages/message.ts'
import { createMessageId } from '../messages/outbox.ts'
import { personOf, type Person } from '../messages/person.ts'
import { Message, decode } from '../proto/index.ts'
import { askMex, readMex } from '../session/mex.ts'
import {
  MuteSetting,
  inviteCodeOf,
  readChannel,
  type ChannelInfo,
  type ChannelPost,
  type ChannelRole,
  type WireChannel
} from './channel.ts'
import type { ChannelEvents } from './events.ts'

/** Numbers that WhatsApp Web 2.3000.1055156383 gives to each query. */
export const QueryId = {
  AcceptInvite: '9580828702035549',
  Create: '25149874324715067',
  Delete: '30062808666639665',
  Demote: '9880997548630971',
  Followers: '27472091235714801',
  Get: '27456920720571478',
  Invite: '9387141988078609',
  Join: '24404358912487870',
  Leave: '9767147403369991',
  List: '25399611239711790',
  RevokeInvite: '9656078347839416',
  Transfer: '9546742745432473',
  Update: '24250201037901610',
  UpdateSetting: '31938993655691868'
} as const

/** Terms that an account accepts once before creating channels. */
const TERMS = { id: '20601218', stage: '5' }

const DEFAULT_POSTS = 50

export interface ChannelChanges {
  name?: string
  /** An empty text deletes it. */
  description?: string
  /** A JPEG image. Null deletes it. */
  picture?: Uint8Array | null
  /** Which emojis can be used to react. */
  reactions?: 'all' | 'basic' | 'none'
}

export interface Follower {
  person: Person
  role: ChannelRole
  since: Date | undefined
}

interface WireFollower {
  node?: { id?: string; display_name?: string; pn?: string }
  role?: string
  follow_time?: string
}

/** What the server tells about channels without being asked. */
interface Notice {
  xwa2_notify_newsletter_on_join?: WireChannel
  xwa2_notify_newsletter_on_leave?: { id: string }
  xwa2_notify_newsletter_on_mute_change?: { id: string; mute?: string }
  xwa2_notify_newsletter_on_metadata_update?: { id: string }
  xwa2_notify_newsletter_on_admin_metadata_update?: { id: string }
  xwa2_notify_newsletter_on_state_change?: { id: string }
}

/** Everything that can be done with channels, apart from publishing in them. */
export class Channels {
  private readonly link: Link
  private readonly announcer: Announcer
  private readonly emit: Emit<ChannelEvents>

  /** @internal */
  constructor(link: Link, announcer: Announcer, emit: Emit<ChannelEvents>) {
    this.link = link
    this.announcer = announcer
    this.emit = emit
  }

  /** By its address in WhatsApp or by its link. */
  async get(channel: string): Promise<ChannelInfo> {
    const code = inviteCodeOf(channel)
    const data = (await askMex(this.link.ask, QueryId.Get, {
      input: {
        key: code ?? channelJid(channel),
        type: code ? 'INVITE' : 'JID',
        view_role: 'SUBSCRIBER'
      },
      fetch_viewer_metadata: true,
      fetch_full_image: true,
      fetch_creation_time: true,
      fetch_wamo_sub: false,
      fetch_status_metadata: false,
      fetch_pinned_messages: false
    })) as { xwa2_newsletter?: WireChannel | null }
    return readFound(data.xwa2_newsletter, channel)
  }

  /** The channels that this account follows or manages. */
  async list(): Promise<ChannelInfo[]> {
    const data = (await askMex(this.link.ask, QueryId.List, {
      fetch_wamo_sub: false,
      fetch_status_metadata: false
    })) as { xwa2_newsletter_subscribed?: WireChannel[] }
    return (data.xwa2_newsletter_subscribed ?? []).map(readChannel)
  }

  /** Accepts the terms of WhatsApp for channels. Without it, `create` fails. */
  async acceptTerms(): Promise<void> {
    await this.link.ask({ xmlns: 'tos', type: 'set', content: [node('notice', TERMS)] })
  }

  async create(
    name: string,
    { description, picture }: Pick<ChannelChanges, 'description' | 'picture'> = {}
  ): Promise<ChannelInfo> {
    const data = (await askMex(this.link.ask, QueryId.Create, {
      input: { name, description, picture: picture ? encodePicture(picture) : undefined }
    })) as { xwa2_newsletter_create?: WireChannel }
    return readFound(data.xwa2_newsletter_create, name)
  }

  async update(channel: string, changes: ChannelChanges): Promise<void> {
    const { name, description, picture, reactions } = changes
    await askMex(this.link.ask, QueryId.Update, {
      newsletter_id: channelJid(channel),
      updates: {
        name,
        description,
        picture: picture === null ? '' : picture && encodePicture(picture),
        settings: reactions ? { reaction_codes: { value: reactions.toUpperCase() } } : null
      }
    })
  }

  delete(channel: string): Promise<void> {
    return this.run(QueryId.Delete, channel)
  }

  follow(channel: string): Promise<void> {
    return this.run(QueryId.Join, channel)
  }

  unfollow(channel: string): Promise<void> {
    return this.run(QueryId.Leave, channel)
  }

  mute(channel: string): Promise<void> {
    return this.setMuted(channel, 'ON')
  }

  unmute(channel: string): Promise<void> {
    return this.setMuted(channel, 'OFF')
  }

  /**
   * Reads the last posts, from the oldest to the newest, or the last ones before another, which is
   * given by its `serverId`.
   */
  async posts(
    channel: string,
    { limit = DEFAULT_POSTS, before }: { limit?: number; before?: number } = {}
  ): Promise<ChannelPost[]> {
    const jid = channelJid(channel)
    const attributes = {
      type: 'jid',
      jid,
      count: String(limit),
      before: before?.toString()
    }
    const response = await this.link.ask({
      xmlns: 'newsletter',
      type: 'get',
      content: [node('messages', attributes)]
    })
    return this.readPosts(jid, findChild(response, 'messages'))
  }

  /** Counts this account among the views of some posts. */
  async markViewed(channel: string, ...posts: Pick<Post, 'serverId'>[]): Promise<void> {
    const attributes = { id: createMessageId(), to: channelJid(channel), type: 'view' }
    const items = posts.map(({ serverId }) => node('item', { server_id: serverId?.toString() }))
    await this.link.deliver(node('receipt', attributes, [node('list', {}, items)]))
  }

  /**
   * Asks for `activity` events: how views and reactions change. The server stops sending them on
   * the date with which it resolves.
   */
  async watch(channel: string): Promise<Date> {
    const response = await this.link.ask({
      xmlns: 'newsletter',
      type: 'set',
      to: channelJid(channel),
      content: [node('live_updates')]
    })
    const seconds = Number(findChild(response, 'live_updates')?.attrs.duration ?? 0)
    return new Date(this.link.now + seconds * 1000)
  }

  /** Only for its owner and its administrators. */
  async followers(channel: string, limit = 100): Promise<Follower[]> {
    const data = (await askMex(this.link.ask, QueryId.Followers, {
      input: { newsletter_id: channelJid(channel), count: limit }
    })) as { xwa2_newsletter_followers?: { followers?: { edges?: WireFollower[] } } }
    const edges = data.xwa2_newsletter_followers?.followers?.edges ?? []
    const { addresses } = this.link
    await addresses.load(edges.flatMap(({ node: { id, pn } = {} }) => [id ?? '', pn ?? '']))
    return edges.map(({ node: { id = '', display_name: name, pn } = {}, role, follow_time: t }) => {
      addresses.learn(id, pn)
      return {
        person: personOf(addresses, id, name),
        role: readChannel({ id: '', viewer_metadata: { role } }).role,
        since: t ? new Date(Number(t) * 1000) : undefined
      }
    })
  }

  /** The person receives a message where they can accept. */
  async inviteAdmin(channel: string, person: string): Promise<void> {
    await this.runOn(QueryId.Invite, channel, person)
  }

  async revokeAdminInvite(channel: string, person: string): Promise<void> {
    await this.runOn(QueryId.RevokeInvite, channel, person)
  }

  acceptAdminInvite(channel: string): Promise<void> {
    return this.run(QueryId.AcceptInvite, channel)
  }

  async demote(channel: string, admin: string): Promise<void> {
    await this.runOn(QueryId.Demote, channel, admin)
  }

  /** Gives the channel to one of its administrators. */
  async transfer(channel: string, admin: string): Promise<void> {
    await this.runOn(QueryId.Transfer, channel, admin)
  }

  /**
   * Receives notifications of the types `newsletter` and `mex`.
   * @internal
   */
  process(notice: BinaryNode): void {
    const { from: channel = '' } = notice.attrs
    for (const child of childrenOf(notice)) {
      if (child.tag === 'live_updates') {
        const posts = this.readPosts(channel, findChild(child, 'messages'))
        if (posts.length > 0) this.emit('channel', { channel, type: 'activity', posts })
      } else if (child.tag === 'update') {
        this.receiveNotice(readMex(child) ?? {})
      }
    }
  }

  private receiveNotice(notice: Notice): void {
    const {
      xwa2_notify_newsletter_on_join: joined,
      xwa2_notify_newsletter_on_leave: left,
      xwa2_notify_newsletter_on_mute_change: muted
    } = notice
    const updated =
      notice.xwa2_notify_newsletter_on_metadata_update ??
      notice.xwa2_notify_newsletter_on_admin_metadata_update ??
      notice.xwa2_notify_newsletter_on_state_change
    if (joined) {
      this.emit('channel', { channel: joined.id, type: 'followed', info: readChannel(joined) })
    } else if (left) {
      this.emit('channel', { channel: left.id, type: 'unfollowed' })
    } else if (muted) {
      this.emit('channel', { channel: muted.id, type: 'muted', isMuted: muted.mute === 'ON' })
    } else if (updated) {
      this.emit('channel', { channel: updated.id, type: 'updated' })
    }
  }

  private readPosts(channel: string, list: BinaryNode | undefined): ChannelPost[] {
    return childrenOf(list)
      .filter(({ tag }) => tag === 'message')
      .map(post => this.readPost(channel, post))
  }

  private readPost(channel: string, post: BinaryNode): ChannelPost {
    const { id = '', t, server_id, is_sender: isSender } = post.attrs
    const serverId = Number(server_id)
    const timestamp = Number(t) * 1000
    const content = bytesOf(findChild(post, 'plaintext'))
    const origin = { chat: channel, sender: channel, fromMe: isSender === 'true' }
    const reactions = childrenOf(findChild(post, 'reactions')).map(
      ({ attrs }) => [attrs.code ?? '', Number(attrs.count)] as const
    )
    return {
      id,
      serverId,
      timestamp: new Date(timestamp),
      message:
        content &&
        this.announcer.build(decode(Message, content), { id, origin, timestamp, serverId }),
      views: countIn(post, 'views_count'),
      forwards: countIn(post, 'forwards_count'),
      reactions: Object.fromEntries(reactions)
    }
  }

  private async setMuted(channel: string, value: 'OFF' | 'ON'): Promise<void> {
    await askMex(this.link.ask, QueryId.UpdateSetting, {
      input: { newsletter_id: channelJid(channel), type: MuteSetting.Posts, value }
    })
  }

  private async run(queryId: string, channel: string): Promise<void> {
    await askMex(this.link.ask, queryId, { newsletter_id: channelJid(channel) })
  }

  private async runOn(queryId: string, channel: string, person: string): Promise<void> {
    const { addresses, ask, devices } = this.link
    const jid = toJid(person)
    await devices.load([jid])
    const variables = {
      newsletter_id: channelJid(channel),
      user_id: addresses.lidOf(jid) ?? jid
    }
    await askMex(ask, queryId, variables)
  }
}

function countIn(post: BinaryNode, tag: string): number | undefined {
  const count = findChild(post, tag)?.attrs.count
  return count === undefined ? undefined : Number(count)
}

function readFound(channel: WireChannel | null | undefined, asked: string): ChannelInfo {
  if (!channel) throw new ArgoticError('INVALID_ARGUMENT', `There is no channel "${asked}"`)
  return readChannel(channel)
}

function channelJid(input: string): string {
  const jid = toJid(input)
  if (!isNewsletter(jid)) {
    throw new ArgoticError('INVALID_ARGUMENT', `"${input}" is not the address of a channel`)
  }
  return jid
}

function encodePicture(picture: Uint8Array): string {
  return Buffer.from(picture).toString('base64')
}
