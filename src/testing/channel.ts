import { bytesOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { MuteSetting, type WireChannel } from '../channels/channel.ts'
import type { Endpoint } from './device.ts'
import type { MockPhone } from './phone.ts'

const DELETED = '8'
const LIVE_UPDATES_S = 300

export interface MockPost {
  id: string
  serverId: number
  type: string
  timestamp: number
  /** The message, without encrypting. */
  plaintext: Buffer
  mediaType: string | undefined
  views: number
  reactions: Map<MockPhone, string>
}

export interface MockChannelDetails {
  jid: string
  name: string
  description?: string
  invite: string
}

/** A channel of the simulated server. Whoever created it is its first administrator. */
export class MockChannel {
  readonly jid: string
  readonly invite: string
  owner: MockPhone
  readonly admins: Set<MockPhone>
  readonly invited = new Set<MockPhone>()
  readonly followers = new Set<MockPhone>()
  readonly muted = new Set<MockPhone>()
  readonly posts: MockPost[] = []
  name: string
  description: string
  private readonly createdAt = Math.floor(Date.now() / 1000)
  private readonly watchers = new Set<Endpoint>()
  private count = 100

  /** @internal */
  constructor(owner: MockPhone, { jid, name, description = '', invite }: MockChannelDetails) {
    this.jid = jid
    this.name = name
    this.description = description
    this.invite = invite
    this.owner = owner
    this.admins = new Set([owner])
  }

  /**
   * Publishes, changes or reacts to a post. Returns what the acknowledgement says.
   * @internal
   */
  receive(stanza: BinaryNode, endpoint: Endpoint, author: MockPhone): BinaryNode['attrs'] {
    const { id = '', type = 'text', edit, server_id: serverId } = stanza.attrs
    if (type === 'reaction') {
      const post = this.posts.find(candidate => String(candidate.serverId) === serverId)
      const { code } = findChild(stanza, 'reaction')?.attrs ?? {}
      if (!post) return { error: '404' }
      if (code) post.reactions.set(author, code)
      else post.reactions.delete(author)
      this.tellWatchers(post)
      return {}
    }
    if (!this.admins.has(author)) return { error: '403' }
    const content = findChild(stanza, 'plaintext')
    const plaintext = Buffer.from(bytesOf(content) ?? [])
    const mediaType = content?.attrs.mediatype
    let post = this.posts.find(candidate => candidate.id === id)
    // Nobody can download the file of a post that does not say how the server called it.
    if (!post && type === 'media' && !stanza.attrs.media_id) return { error: '400' }
    if (post && edit === DELETED) {
      this.posts.splice(this.posts.indexOf(post), 1)
    } else if (post) {
      post.plaintext = plaintext
    } else {
      post = {
        id,
        serverId: ++this.count,
        type,
        timestamp: Math.floor(Date.now() / 1000),
        plaintext,
        mediaType,
        views: 0,
        reactions: new Map()
      }
      this.posts.push(post)
    }
    const attributes = {
      from: this.jid,
      id,
      type,
      edit,
      t: String(post.timestamp),
      server_id: String(post.serverId)
    }
    const message = node('message', attributes, [
      node('plaintext', { mediatype: mediaType }, plaintext)
    ])
    for (const person of new Set([...this.admins, ...this.followers])) {
      for (const receiver of [person, ...person.devices.values()]) {
        if (receiver !== endpoint) receiver.deliver(message)
      }
    }
    return { server_id: String(post.serverId) }
  }

  /** @internal */
  view(serverId: string | undefined): void {
    const post = this.posts.find(candidate => String(candidate.serverId) === serverId)
    if (!post) return
    post.views++
    this.tellWatchers(post)
  }

  /**
   * Starts to tell a client how the numbers of the posts change. Returns for how many seconds.
   * @internal
   */
  watch(endpoint: Endpoint): number {
    this.watchers.add(endpoint)
    return LIVE_UPDATES_S
  }

  /**
   * The channel as the server describes it to somebody.
   * @internal
   */
  describe(viewer: MockPhone): WireChannel {
    const role = this.admins.has(viewer) ? 'ADMIN' : 'SUBSCRIBER'
    const takesPart = this.admins.has(viewer) || this.followers.has(viewer)
    return {
      id: this.jid,
      state: { type: 'ACTIVE' },
      thread_metadata: {
        creation_time: String(this.createdAt),
        name: { text: this.name },
        description: { text: this.description },
        invite: this.invite,
        subscribers_count: String(this.followers.size),
        verification: 'UNVERIFIED'
      },
      viewer_metadata: {
        role: viewer === this.owner ? 'OWNER' : takesPart ? role : 'GUEST',
        settings: [{ type: MuteSetting.Posts, value: this.muted.has(viewer) ? 'ON' : 'OFF' }]
      }
    }
  }

  private tellWatchers(post: MockPost): void {
    const t = String(Math.floor(Date.now() / 1000))
    for (const endpoint of this.watchers) {
      endpoint.deliver(
        node(
          'notification',
          { id: `${post.serverId}-${t}`, type: 'newsletter', from: this.jid, t },
          [node('live_updates', {}, [node('messages', { t }, [describePost(post)])])]
        )
      )
    }
  }
}

export function describePost(post: MockPost, { withContent = false } = {}): BinaryNode {
  const { id, serverId, type, timestamp, plaintext, mediaType, views, reactions } = post
  const codes = Map.groupBy(reactions.values(), code => code)
  return node('message', { id, server_id: String(serverId), type, t: String(timestamp) }, [
    ...(withContent ? [node('plaintext', { mediatype: mediaType }, plaintext)] : []),
    node('views_count', { count: String(views) }),
    node('forwards_count', { count: '0' }),
    node(
      'reactions',
      {},
      [...codes].map(([code, list]) => node('reaction', { code, count: String(list.length) }))
    )
  ])
}
