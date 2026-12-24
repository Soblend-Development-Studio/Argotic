import type { Person } from '../messages/person.ts'
import type { GroupInfo, GroupSettings, LinkedGroup } from './group.ts'

interface GroupEvent {
  group: string
  /** Who did it. WhatsApp does not always say it. */
  author: Person | undefined
  timestamp: Date
}

export interface GroupMembersChange extends GroupEvent {
  /**
   * `requested` are the people who want to join, and `requestCancelled` the ones who changed their
   * mind or were rejected.
   */
  type: 'added' | 'demoted' | 'left' | 'promoted' | 'removed' | 'requestCancelled' | 'requested'
  members: Person[]
}

/** This account is in a new group, because it created it or because somebody added it. */
export interface GroupJoin extends GroupEvent {
  type: 'joined'
  info: GroupInfo
}

export interface GroupUpdate extends GroupEvent {
  type: 'updated'
  /** Only what changed. An empty description means that it was deleted. */
  changes: GroupSettings & { subject?: string; description?: string }
}

export interface GroupInviteChange extends GroupEvent {
  type: 'inviteChanged'
  code: string
}

export interface GroupPictureChange extends GroupEvent {
  type: 'pictureChanged'
  isRemoved: boolean
}

/** Groups enter or leave a community. */
export interface GroupLinkChange extends GroupEvent {
  type: 'linked' | 'unlinked'
  groups: LinkedGroup[]
}

export interface GroupDeletion extends GroupEvent {
  type: 'deleted'
}

export type GroupChange =
  | GroupDeletion
  | GroupInviteChange
  | GroupJoin
  | GroupLinkChange
  | GroupMembersChange
  | GroupPictureChange
  | GroupUpdate

export interface GroupEvents {
  /** Something changed in a group. `type` says what. */
  group: [change: GroupChange]
}
