import type { Message } from '../messages/message.ts'

const LINK = 'https://whatsapp.com/channel/'
const MEDIA_HOST = 'https://mmg.whatsapp.net'

const ROLES: Record<string, ChannelRole | undefined> = {
  OWNER: 'owner',
  ADMIN: 'admin',
  SUBSCRIBER: 'follower'
}

/** What this account can do in a channel. */
export type ChannelRole = 'admin' | 'follower' | 'none' | 'owner'

export interface ChannelInfo {
  jid: string
  name: string
  description: string | undefined
  createdAt: Date | undefined
  /** Address where anybody can follow it. */
  link: string | undefined
  followers: number
  isVerified: boolean
  /** WhatsApp suspends channels that break its rules, in the whole world or in some countries. */
  state: 'active' | 'deleted' | 'suspended'
  role: ChannelRole
  /** This account is not notified of what is new. */
  isMuted: boolean
  picture: string | undefined
}

/** Something published in a channel, with the numbers that everybody can see. */
export interface ChannelPost {
  id: string
  /** Number of the post in its channel. */
  serverId: number
  timestamp: Date
  /** Undefined when only the numbers have changed. */
  message: Message | undefined
  views: number | undefined
  forwards: number | undefined
  /** How many people reacted with each emoji. */
  reactions: Record<string, number>
}

/** A channel as the server describes it. */
export interface WireChannel {
  id: string
  state?: { type?: string } | null
  thread_metadata?: {
    creation_time?: string
    name?: { text?: string }
    description?: { text?: string }
    invite?: string
    picture?: { direct_path?: string } | null
    preview?: { direct_path?: string } | null
    subscribers_count?: string
    verification?: string
  } | null
  viewer_metadata?: {
    role?: string
    /** Older answers have this one instead of `settings`. */
    mute?: string
    settings?: { type?: string; value?: string }[] | null
  } | null
}

export function readChannel({ id, state, ...rest }: WireChannel): ChannelInfo {
  const { name, description, invite, picture, preview, ...thread } = rest.thread_metadata ?? {}
  const viewer = rest.viewer_metadata ?? {}
  const mute = viewer.settings?.find(({ type }) => type === MuteSetting.Posts)?.value
  const path = picture?.direct_path ?? preview?.direct_path
  return {
    jid: id,
    name: name?.text ?? '',
    description: description?.text || undefined,
    createdAt: thread.creation_time ? new Date(Number(thread.creation_time) * 1000) : undefined,
    link: invite && LINK + invite,
    followers: Number(thread.subscribers_count ?? 0),
    isVerified: thread.verification === 'VERIFIED',
    state: readState(state?.type),
    role: ROLES[viewer.role ?? ''] ?? 'none',
    isMuted: (mute ?? viewer.mute) === 'ON',
    picture: path && MEDIA_HOST + path
  }
}

/** What each setting of a follower silences. */
export const MuteSetting = { Posts: 'MUTE_ADMIN_ACTIVITY' } as const

function readState(type = 'ACTIVE'): ChannelInfo['state'] {
  if (type === 'ACTIVE') return 'active'
  return type.endsWith('SUSPENDED') ? 'suspended' : 'deleted'
}

/** The code at the end of the address of a channel, or undefined if it is not one. */
export function inviteCodeOf(address: string): string | undefined {
  return /whatsapp\.com\/channel\/([\w-]+)/.exec(address)?.[1]
}
