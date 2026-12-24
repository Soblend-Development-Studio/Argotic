import type { ChannelInfo, ChannelPost } from './channel.ts'

/** Something that happened with a channel, apart from new posts, which are `post` events. */
export type ChannelChange = { channel: string } & (
  | { type: 'activity'; posts: ChannelPost[] }
  | { type: 'followed'; info: ChannelInfo }
  | { type: 'muted'; isMuted: boolean }
  | { type: 'unfollowed' }
  /** Its details changed, and `channels.get` tells how they are now. */
  | { type: 'updated' }
)

export interface ChannelEvents {
  channel: [change: ChannelChange]
}
