import { Blocklist } from '../account/blocklist.ts'
import { Calls } from '../account/calls.ts'
import { Chats } from '../account/chats.ts'
import { Contacts } from '../account/contacts.ts'
import type { AccountEvents } from '../account/events.ts'
import { AccountNotices } from '../account/notices.ts'
import { Presence } from '../account/presence.ts'
import { Privacy } from '../account/privacy.ts'
import { Profile } from '../account/profile.ts'
import { SettingsReader } from '../account/settings-reader.ts'
import { AppState } from '../app-state/app-state.ts'
import { Server, formatJid } from '../binary/jid.ts'
import { Channels } from '../channels/channels.ts'
import type { ChannelEvents } from '../channels/events.ts'
import { Communities } from '../groups/communities.ts'
import { GroupDirectory } from '../groups/directory.ts'
import type { GroupEvents } from '../groups/events.ts'
import { Groups } from '../groups/groups.ts'
import { History, type HistoryHost } from '../history/history.ts'
import type { Converter } from '../media/converter.ts'
import { Media, type MediaOptions } from '../media/media.ts'
import { WireNames } from '../messages/addressing.ts'
import type { Dispatcher } from '../messages/dispatcher.ts'
import type { Emit, MessagingEvents } from '../messages/events.ts'
import { Messenger } from '../messages/messenger.ts'
import { LidMigrationPayload, decode, type proto } from '../proto/index.ts'
import type { Session } from '../session/session.ts'

export type FeatureEvents = AccountEvents & ChannelEvents & GroupEvents & MessagingEvents

export interface FeaturesHost {
  media: MediaOptions
  converter?: Converter
  dispatcher: Dispatcher
  emit: Emit<FeatureEvents>
  /** Receives the chats that there were before. Undefined if they are not wanted. */
  onHistory: HistoryHost['announce'] | false
  /** Something failed that nobody was waiting for. */
  onError(cause: unknown): void
}

/** Everything that an account can do, on top of the session that keeps it connected. */
export class Features {
  readonly messenger: Messenger
  readonly directory: GroupDirectory
  readonly groups: Groups
  readonly communities: Communities
  readonly channels: Channels
  readonly presence: Presence
  readonly privacy: Privacy
  readonly profile: Profile
  readonly blocklist: Blocklist
  readonly contacts: Contacts
  readonly chats: Chats
  readonly calls: Calls
  readonly history: History
  readonly media: Media
  readonly state: AppState
  private readonly session: Session
  private readonly host: FeaturesHost

  constructor(session: Session, host: FeaturesHost) {
    const { emit } = host
    this.session = session
    this.host = host
    const onError = (cause: unknown) => host.onError(cause)
    const names = new WireNames(session.addresses)
    const directory = new GroupDirectory(session, { names, emit })
    const privacy = new Privacy(session)
    const media = new Media(session.ask, host.media)
    const messenger = new Messenger(session, {
      names,
      media,
      converter: host.converter,
      dispatcher: host.dispatcher,
      roster: directory,
      emit,
      onPeerMessage: (message, { id }) => this.receiveFromPhone(message, id),
      onError,
      sharesReads: async () => (await privacy.get()).readReceipts
    })
    const { announcer, outbox, receipts, tokens } = messenger
    const presence = new Presence(session, { receipts, tokens, emit })
    const reader = new SettingsReader(session, { tokens, presence, emit })
    const state = new AppState(session, {
      media,
      outbox,
      announce: (changes, isInitial) => reader.read(changes, isInitial),
      onError
    })
    this.messenger = messenger
    this.directory = directory
    this.privacy = privacy
    this.media = media
    this.presence = presence
    this.state = state
    this.groups = new Groups(session, directory, tokens)
    this.communities = new Communities(session, directory)
    this.channels = new Channels(session, announcer, emit)
    this.profile = new Profile(session, { tokens, state, presence })
    this.blocklist = new Blocklist(session)
    this.contacts = new Contacts(session, { tokens, state })
    this.chats = new Chats(session, { state, names, messenger, groups: this.groups })
    this.calls = new Calls(session, emit)
    this.history = new History(session, {
      messenger,
      media,
      announce: host.onHistory || undefined,
      onError
    })
    this.listen()
  }

  /** Reads what the previous process left. */
  async load(): Promise<void> {
    await Promise.all([this.messenger.load(), this.directory.load()])
  }

  /** Has to be called on each connection. */
  greet(): void {
    this.presence.announce()
    this.media.prepare()
    const { history, messenger, state } = this
    for (const work of [state.resume(), history.resume(), messenger.outbox.resume()]) {
      work.catch((cause: unknown) => this.host.onError(cause))
    }
  }

  /** The server says that something changed while the client was away. */
  refresh(subject: string): void {
    if (subject === 'groups') this.directory.clear()
    else if (subject === 'syncd_app_state') void this.state.refresh()
  }

  private listen(): void {
    const { calls, channels, directory, messenger, presence, privacy, session, state } = this
    const { inbox, receipts, reuploads, tokens } = messenger
    const notices = new AccountNotices(session, privacy, this.host.emit)
    session.onStanza('message', inbox)
    session.onStanza('status', inbox)
    session.onStanza('receipt', receipts)
    session.onStanza('presence', presence)
    session.onStanza('chatstate', presence)
    session.onStanza('call', calls)
    session.onNotification('account_sync', notices)
    session.onNotification('mediaretry', reuploads)
    session.onNotification('mex', channels)
    session.onNotification('newsletter', channels)
    session.onNotification('picture', notices)
    session.onNotification('privacy_token', tokens)
    session.onNotification('server_sync', state)
    session.onNotification('status', notices)
    session.onNotification('w:gp2', directory)
  }

  /** What takes long is processed apart, because messages should not wait for it. */
  private receiveFromPhone(message: proto.Message.ProtocolMessage, id: string): void {
    const { appStateSyncKeyShare: keys, historySyncNotification: part } = message
    const { encodedMappingPayload: people } = message.lidMigrationMappingSyncMessage ?? {}
    if (part) this.history.receive(part, id)
    if (people) this.learnIdentifiers(people)
    if (keys) this.state.acceptKeys(keys).catch((cause: unknown) => this.host.onError(cause))
  }

  /** The phone tells the private identifiers of everybody when it starts to use them. */
  private learnIdentifiers(payload: Uint8Array): void {
    const { pnToLidMappings = [] } = decode(LidMigrationPayload, payload)
    for (const { pn, assignedLid, latestLid } of pnToLidMappings) {
      const phone = formatJid(String(pn), Server.User)
      const lid = formatJid(String(latestLid || assignedLid), Server.Lid)
      this.session.addresses.learn(phone, lid)
    }
  }
}
