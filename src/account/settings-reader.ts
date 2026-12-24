import { toUserJid } from '../binary/jid.ts'
import { asBuffer } from '../bytes.ts'
import type { StateChange } from '../app-state/mutations.ts'
import type { Emit } from '../messages/events.ts'
import type { Link } from '../messages/link.ts'
import type { MessageRef } from '../messages/message.ts'
import { personOf, publicJid } from '../messages/person.ts'
import type { TrustTokens } from '../messages/trust-tokens.ts'
import { Pace } from '../pace.ts'
import type { proto } from '../proto/index.ts'
import type { AccountEvents, ChatChange } from './events.ts'
import type { Presence } from './presence.ts'

const SLICE = 100
/** How the settings about messages say that the author is this account. */
const YES = '1'
const NOBODY = '0'

export interface SettingsReaderParts {
  tokens: TrustTokens
  presence: Presence
  emit: Emit<Pick<AccountEvents, 'chat' | 'contact'>>
}

type ChatEvent = Pick<ChatChange, 'type'> & Partial<Record<'target' | 'until', unknown>>

/** Understands the settings that other devices of the account change. */
export class SettingsReader {
  private readonly link: Link
  private readonly parts: SettingsReaderParts

  constructor(link: Link, parts: SettingsReaderParts) {
    this.link = link
    this.parts = parts
  }

  async read(changes: readonly StateChange[], isInitial: boolean): Promise<void> {
    const pace = new Pace()
    for (let start = 0; start < changes.length; start += SLICE) {
      const slice = changes.slice(start, start + SLICE)
      await this.link.addresses.load(slice.flatMap(peopleIn))
      await pace.each(slice, change => this.apply(change, isInitial))
    }
  }

  private apply({ index, value }: StateChange, isInitial: boolean): void {
    const [name, subject = ''] = index
    const { emit, presence, tokens } = this.parts
    switch (name) {
      case 'contact':
      case 'lid_contact': {
        const { addresses } = this.link
        const contact = value?.contactAction ?? value?.lidContactAction ?? {}
        const { fullName, firstName, username } = contact
        const lid = value?.contactAction?.lidJid
        addresses.learn(subject, lid)
        addresses.learnUsername(lid ?? subject, username)
        const person = personOf(addresses, subject)
        emit('contact', { person, type: 'name', name: fullName || firstName, isInitial })
        break
      }
      case 'nct_salt_sync': {
        const salt = value?.nctSaltSyncAction?.salt
        tokens.acceptSalt(salt && asBuffer(salt))
        break
      }
      case 'setting_pushName': {
        const chosen = value?.pushNameSetting?.name
        if (!chosen || chosen === this.link.account.name) break
        this.link.rename(chosen)
        presence.announce()
        break
      }
      default:
        if (value) this.announceChat(index, value, isInitial)
    }
  }

  private announceChat(
    [name, chat = '', ...message]: readonly string[],
    value: proto.SyncActionValue,
    isInitial: boolean
  ): void {
    const change = this.describe(name, chat, message, value)
    if (!change) return
    this.parts.emit('chat', {
      chat: publicJid(this.link.addresses, chat),
      timestamp: new Date(Number(value.timestamp ?? 0)),
      isInitial,
      ...change
    } as ChatChange)
  }

  private describe(
    name: string,
    chat: string,
    message: readonly string[],
    value: proto.SyncActionValue
  ): ChatEvent | undefined {
    switch (name) {
      case 'archive':
        return { type: value.archiveChatAction?.archived ? 'archived' : 'unarchived' }
      case 'clearChat':
        return { type: 'cleared' }
      case 'deleteChat':
        return { type: 'deleted' }
      case 'deleteMessageForMe':
        return { type: 'messageDeleted', target: this.targetOf(chat, message) }
      case 'markChatAsRead':
        return { type: value.markChatAsReadAction?.read ? 'read' : 'unread' }
      case 'mute': {
        const { muted, muteEndTimestamp } = value.muteAction ?? {}
        if (!muted) return { type: 'unmuted' }
        const end = Number(muteEndTimestamp ?? 0)
        return { type: 'muted', until: end > 0 ? new Date(end) : undefined }
      }
      case 'pin_v1':
        return { type: value.pinAction?.pinned ? 'pinned' : 'unpinned' }
      case 'star': {
        const type = value.starAction?.starred ? 'messageStarred' : 'messageUnstarred'
        return { type, target: this.targetOf(chat, message) }
      }
      default:
        return undefined
    }
  }

  private targetOf(chat: string, [id = '', own, author]: readonly string[]): MessageRef {
    const { account, addresses } = this.link
    const fromMe = own === YES
    const sender = fromMe ? account.jid : author && author !== NOBODY ? author : chat
    return {
      id,
      chat: publicJid(addresses, chat),
      fromMe,
      sender: { jid: publicJid(addresses, toUserJid(sender)) }
    }
  }
}

/** Everybody who appears in a change, to know both of their identifiers. */
function peopleIn({ index, value }: StateChange): string[] {
  const [, subject, , , author] = index
  return [subject, author, value?.contactAction?.lidJid].filter(jid => jid !== undefined)
}
