import { childrenOf, findChild, node } from '../binary/node.ts'
import type { Link } from '../messages/link.ts'

/** `contactsExcept` uses the list of exceptions that was chosen on the phone. */
export type Audience = 'all' | 'contacts' | 'contactsExcept' | 'nobody'

export interface PrivacySettings {
  lastSeen: Audience
  online: 'all' | 'sameAsLastSeen'
  picture: Audience
  about: Audience
  /** Who can add this account to groups. */
  groups: Audience
  /** `known` are the contacts and those this account has written to. */
  calls: 'all' | 'contacts' | 'known'
  messages: 'all' | 'contacts'
  /** Others see that this account has read their messages, and it sees the same of them. */
  readReceipts: boolean
}

type Setting = keyof PrivacySettings
type Choice = Exclude<PrivacySettings[Setting], boolean>

const CATEGORIES: Record<Setting, string> = {
  lastSeen: 'last',
  online: 'online',
  picture: 'profile',
  about: 'status',
  groups: 'groupadd',
  calls: 'calladd',
  messages: 'messages',
  readReceipts: 'readreceipts'
}

const VALUES: Record<Choice, string> = {
  all: 'all',
  contacts: 'contacts',
  contactsExcept: 'contact_blacklist',
  known: 'known',
  nobody: 'none',
  sameAsLastSeen: 'match_last_seen'
}

const SETTINGS = Object.entries(CATEGORIES) as [Setting, string][]
const CHOICES = new Map(Object.entries(VALUES).map(([choice, value]) => [value, choice as Choice]))

/** The privacy settings of the account. They are read once, and again when they change. */
export class Privacy {
  private readonly link: Link
  private settings: Promise<PrivacySettings> | undefined

  /** @internal */
  constructor(link: Link) {
    this.link = link
  }

  async get(): Promise<PrivacySettings> {
    this.settings ??= this.fetch()
    try {
      return await this.settings
    } catch (error) {
      this.settings = undefined
      throw error
    }
  }

  async update(changes: Partial<PrivacySettings>): Promise<void> {
    const categories = Object.entries(changes).map(([setting, choice]) => {
      const name = CATEGORIES[setting as Setting]
      const wanted = typeof choice === 'boolean' ? (choice ? 'all' : 'nobody') : choice
      return node('category', { name, value: VALUES[wanted] })
    })
    this.settings = undefined
    await this.link.ask({
      xmlns: 'privacy',
      type: 'set',
      content: [node('privacy', {}, categories)]
    })
  }

  /** Seconds that messages last in the chats that start from now on. Zero makes them stay. */
  async setDefaultTimer(seconds: number): Promise<void> {
    await this.link.ask({
      xmlns: 'disappearing_mode',
      type: 'set',
      content: [node('disappearing_mode', { duration: String(seconds) })]
    })
  }

  /**
   * The settings may have changed on another device.
   * @internal
   */
  forget(): void {
    this.settings = undefined
  }

  private async fetch(): Promise<PrivacySettings> {
    const response = await this.link.ask({
      xmlns: 'privacy',
      type: 'get',
      content: [node('privacy')]
    })
    const values = new Map(
      childrenOf(findChild(response, 'privacy')).map(({ attrs }) => [attrs.name, attrs.value])
    )
    const settings = SETTINGS.map(([setting, category]) => {
      const value = values.get(category) ?? 'all'
      return [setting, setting === 'readReceipts' ? value !== 'none' : CHOICES.get(value)]
    })
    return Object.fromEntries(settings) as PrivacySettings
  }
}
