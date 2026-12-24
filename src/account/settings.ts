import type { AppState } from '../app-state/app-state.ts'
import type { StateCollection } from '../app-state/mutations.ts'
import type { proto } from '../proto/index.ts'

/** Where each setting is kept, and the version of its format. */
const FORMATS = {
  archive: ['regular_low', 3],
  clearChat: ['regular_high', 6],
  contact: ['critical_unblock_low', 2],
  deleteChat: ['regular_high', 6],
  deleteMessageForMe: ['regular_high', 3],
  lid_contact: ['critical_unblock_low', 1],
  markChatAsRead: ['regular_low', 3],
  mute: ['regular_high', 2],
  pin_v1: ['regular_low', 5],
  setting_pushName: ['critical_block', 1],
  star: ['regular_high', 2]
} as const satisfies Record<string, readonly [StateCollection, number]>

export interface Setting {
  name: keyof typeof FORMATS
  /** What it is about: a chat, a message, a person. */
  subject?: readonly string[]
  /** Undefined deletes the setting. */
  value: proto.SyncActionValue | undefined
}

/** Changes settings in every device of the account. All of them must be kept in the same place. */
export function saveSettings(state: AppState, settings: readonly Setting[]): Promise<void> {
  const [collection] = FORMATS[settings[0].name]
  return state.change(
    collection,
    settings.map(({ name, subject = [], value }) => ({
      index: [name, ...subject],
      value,
      version: FORMATS[name][1]
    }))
  )
}
