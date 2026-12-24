import type { AppState } from '../app-state/app-state.ts'
import { isGroup, toJid } from '../binary/jid.ts'
import { ArgoticError } from '../errors.ts'
import type { Groups } from '../groups/groups.ts'
import type { WireNames } from '../messages/addressing.ts'
import type { Link } from '../messages/link.ts'
import type { Message, MessageRef } from '../messages/message.ts'
import type { Messenger } from '../messages/messenger.ts'
import type { proto } from '../proto/index.ts'
import { saveSettings, type Setting } from './settings.ts'

const FOREVER = -1
const YES = '1'
const NO = '0'

export interface ChatsParts {
  state: AppState
  names: WireNames
  messenger: Messenger
  groups: Groups
}

/**
 * What this account decides about its chats and messages. The people in them do not see it, except
 * for the timer of the messages.
 */
export class Chats {
  private readonly link: Link
  private readonly parts: ChatsParts

  /** @internal */
  constructor(link: Link, parts: ChatsParts) {
    this.link = link
    this.parts = parts
  }

  /** Silences a chat during some seconds, or until `unmute` if they are not given. */
  mute(chat: string, seconds?: number): Promise<void> {
    const muteEndTimestamp = seconds === undefined ? FOREVER : this.link.now + seconds * 1000
    return this.save(chat, {
      name: 'mute',
      value: { muteAction: { muted: true, muteEndTimestamp } }
    })
  }

  unmute(chat: string): Promise<void> {
    return this.save(chat, { name: 'mute', value: { muteAction: { muted: false } } })
  }

  /** Keeps a chat at the top of the list. */
  pin(chat: string): Promise<void> {
    return this.save(chat, this.pinned(true), this.archived(false))
  }

  unpin(chat: string): Promise<void> {
    return this.save(chat, this.pinned(false))
  }

  archive(chat: string): Promise<void> {
    return this.save(chat, this.archived(true), this.pinned(false))
  }

  unarchive(chat: string): Promise<void> {
    return this.save(chat, this.archived(false))
  }

  /** Only changes how this account sees the chat. To tell the others, use `Message.markRead`. */
  markRead(chat: string): Promise<void> {
    return this.markAs(chat, true)
  }

  markUnread(chat: string): Promise<void> {
    return this.markAs(chat, false)
  }

  /** Deletes the messages of a chat, only for this account. */
  clear(chat: string): Promise<void> {
    const value = { clearChatAction: { messageRange: this.untilNow() } }
    return this.save(chat, { name: 'clearChat', subject: [YES, YES], value })
  }

  /** Deletes a chat, only for this account. It does not leave the group. */
  delete(chat: string): Promise<void> {
    const value = { deleteChatAction: { messageRange: this.untilNow() } }
    return this.save(chat, { name: 'deleteChat', subject: [YES], value })
  }

  star(message: MessageRef): Promise<void> {
    return this.saveMessage(message, 'star', { starAction: { starred: true } })
  }

  unstar(message: MessageRef): Promise<void> {
    return this.saveMessage(message, 'star', { starAction: { starred: false } })
  }

  /** Deletes a message, only for this account. */
  deleteForMe(message: Message): Promise<void> {
    const messageTimestamp = Math.floor(message.timestamp.getTime() / 1000)
    return this.saveMessage(message, 'deleteMessageForMe', {
      deleteMessageForMeAction: { deleteMedia: true, messageTimestamp }
    })
  }

  /** Makes new messages disappear after some seconds. Zero makes them stay. */
  async setTimer(chat: string, seconds: number): Promise<void> {
    const { groups, messenger } = this.parts
    if (isGroup(toJid(chat))) await groups.update(chat, { expiresIn: seconds })
    else await messenger.setTimer(chat, seconds)
  }

  private markAs(chat: string, read: boolean): Promise<void> {
    const value = { markChatAsReadAction: { read, messageRange: this.untilNow() } }
    return this.save(chat, { name: 'markChatAsRead', value })
  }

  private pinned(pinned: boolean): Setting {
    return { name: 'pin_v1', value: { pinAction: { pinned } } }
  }

  private archived(archived: boolean): Setting {
    const value = { archiveChatAction: { archived, messageRange: this.untilNow() } }
    return { name: 'archive', value }
  }

  /** Which messages a change covers. The ones that arrive later bring the chat back. */
  private untilNow(): proto.SyncActionValue.SyncActionMessageRange {
    return { lastMessageTimestamp: Math.floor(this.link.now / 1000) }
  }

  private async saveMessage(
    { id, chat, fromMe, sender }: MessageRef,
    name: 'deleteMessageForMe' | 'star',
    value: proto.SyncActionValue
  ): Promise<void> {
    let author = NO
    if (isGroup(chat) && !fromMe) {
      if (!sender) {
        throw new ArgoticError('INVALID_ARGUMENT', `The author of message ${id} is missing`)
      }
      await this.link.addresses.load([sender.jid])
      author = this.parts.names.nameIn(chat, sender.jid)
    }
    await this.save(chat, { name, subject: [id, fromMe ? YES : NO, author], value })
  }

  private async save(chat: string, ...settings: Setting[]): Promise<void> {
    const { names, state } = this.parts
    const jid = toJid(chat)
    await this.link.addresses.load([jid])
    const subject = names.nameIn(jid, jid)
    await saveSettings(
      state,
      settings.map(setting => ({ ...setting, subject: [subject, ...(setting.subject ?? [])] }))
    )
  }
}
