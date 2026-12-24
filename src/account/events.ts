import type { MessageRef } from '../messages/message.ts'
import type { Person } from '../messages/person.ts'
import type { Call } from './calls.ts'

export type PresenceState = 'offline' | 'online' | 'paused' | 'recording' | 'typing'

export interface PresenceChange {
  /** Where they are writing. For the rest, the person. */
  chat: string
  sender: Person
  /** `paused` means that they stopped typing or recording. */
  state: PresenceState
  /** Only when they go offline, and if their privacy settings allow it. */
  lastSeen: Date | undefined
}

/** Something that arrives because this account decided it, maybe long ago. */
interface Decision {
  /** It is part of the copy of everything that a client receives when it is linked. */
  isInitial: boolean
}

export type ContactChange = { person: Person } & (
  | { type: 'about'; about: string }
  | { type: 'picture'; isRemoved: boolean }
  /** The name that this account gives to the person. Undefined if they are not a contact now. */
  | ({ type: 'name'; name: string | undefined } & Decision)
)

/** Something that was done with a chat from another device of this account. */
export type ChatChange = { chat: string; timestamp: Date } & Decision &
  (
    | {
        type:
          | 'archived'
          | 'cleared'
          | 'deleted'
          | 'pinned'
          | 'read'
          | 'unarchived'
          | 'unmuted'
          | 'unpinned'
          | 'unread'
      }
    /** Undefined if it has no end. */
    | { type: 'muted'; until: Date | undefined }
    | { type: 'messageDeleted' | 'messageStarred' | 'messageUnstarred'; target: MessageRef }
  )

export interface AccountEvents {
  /** Only for the people given to `presence.subscribe`, and while this account is online. */
  presence: [change: PresenceChange]
  /** Somebody changed their picture or their description, or this account changed their name. */
  contact: [change: ContactChange]
  chat: [change: ChatChange]
  /** Somebody calls, answers or hangs up. */
  call: [call: Call]
}
