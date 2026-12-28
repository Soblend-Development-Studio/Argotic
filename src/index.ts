export { Client } from './client/client.ts'
export { CommandRouter } from './client/command-router.ts'
export { SessionManager } from './client/session-manager.ts'
export { ArgoticError, BannedError, DecryptError, MediaError, QueryError } from './errors.ts'
export { encodeQr } from './qr/qr-code.ts'
export { renderQr } from './qr/render.ts'
export { memoryStore } from './store/memory.ts'
export { Metrics } from './telemetry/metrics.ts'

// To build what is given to `client.query`, and to read its answer.
export { bytesOf, childrenOf, findChild, node, textOf } from './binary/node.ts'

export type {
  Command,
  CommandContext,
  CommandHandler,
  CommandOptions,
  CommandRefusal,
  CommandRouterOptions
} from './client/command-router.ts'
export type { ClientEvents, OwnAccount } from './client/events.ts'
export type { Context, ContextState, Middleware, Next } from './client/middleware.ts'
export type { ClientOptions } from './client/options.ts'
export type { Plugin } from './client/plugin.ts'
export type { QueueOptions } from './client/send-queue.ts'
export type { SessionManagerOptions } from './client/session-manager.ts'
export type { StatusOptions, Statuses } from './client/statuses.ts'
export type { DecryptFailure, ErrorCode, MediaFailure } from './errors.ts'
export type { QrMatrix } from './qr/qr-code.ts'

export type {
  AlbumContent,
  AudioContent,
  ChoiceContent,
  ContactCard,
  ContactsContent,
  DocumentContent,
  EventContent,
  GroupInviteContent,
  ImageContent,
  LocationContent,
  MessageContent,
  PollContent,
  StickerContent,
  TextContent,
  UnsupportedContent,
  VideoContent
} from './messages/content.ts'
export type { Priority } from './messages/dispatcher.ts'
export type {
  DisappearingTimer,
  EventAnswer,
  EventResponse,
  MessageDeletion,
  MessageEdit,
  MessagePin,
  PollVote,
  Reaction,
  Receipt,
  UndecryptableMessage
} from './messages/events.ts'
export type { Message, MessageRef, QuotedMessage } from './messages/message.ts'
export type {
  AlbumItem,
  OutgoingAudio,
  OutgoingContacts,
  OutgoingContent,
  OutgoingDocument,
  OutgoingEvent,
  OutgoingForward,
  OutgoingGroupInvite,
  OutgoingImage,
  OutgoingLocation,
  OutgoingMedia,
  OutgoingPoll,
  OutgoingRaw,
  OutgoingSticker,
  OutgoingText,
  OutgoingVideo,
  SendOptions
} from './messages/outgoing.ts'
export type { Person } from './messages/person.ts'
export type { HistoryPart, History } from './history/history.ts'
export type { MediaFile, MediaKind, RemoteFile, UploadedFile } from './media/file.ts'
export type { Converter, ConvertibleFile, StickerLook } from './media/converter.ts'
export type { Media, TransferOptions, UploadOptions } from './media/media.ts'
export type { StickerCredits } from './media/sticker-file.ts'
export type { MediaSource } from './media/source.ts'

export type { Communities, NewCommunityOptions } from './groups/communities.ts'
export type {
  GroupChange,
  GroupDeletion,
  GroupInviteChange,
  GroupJoin,
  GroupLinkChange,
  GroupMembersChange,
  GroupPictureChange,
  GroupUpdate
} from './groups/events.ts'
export type { GroupInfo, GroupMember, GroupSettings, LinkedGroup } from './groups/group.ts'
export type {
  GroupChanges,
  Groups,
  JoinRequest,
  MemberResult,
  NewGroupOptions
} from './groups/groups.ts'
export type { ChannelInfo, ChannelPost, ChannelRole } from './channels/channel.ts'
export type { ChannelChanges, Channels, Follower } from './channels/channels.ts'
export type { ChannelChange } from './channels/events.ts'

export type { Blocklist } from './account/blocklist.ts'
export type { Call, CallState, Calls } from './account/calls.ts'
export type { Chats } from './account/chats.ts'
export type {
  BusinessProfile,
  ContactInfo,
  Contacts,
  LookupResult,
  OpeningHours
} from './account/contacts.ts'
export type { ChatChange, ContactChange, PresenceChange, PresenceState } from './account/events.ts'
export type { Presence } from './account/presence.ts'
export type { Audience, Privacy, PrivacySettings } from './account/privacy.ts'
export type { Picture, Profile } from './account/profile.ts'

export type { BinaryNode, NodeContent } from './binary/node.ts'
export type { proto } from './proto/index.ts'
export type { Browser, Version } from './session/login.ts'
export type { QrCode } from './session/pairing.ts'
export type { Query } from './session/queries.ts'
export type { ConnectionState, ReconnectPolicy } from './session/session.ts'
export type { Collection, MaybePromise, Store, StoreWrite } from './store/store.ts'
export type { LatencySummary, MetricsSnapshot, SessionMetrics } from './telemetry/metrics.ts'
export type { EventTrace, QueryTrace, SendTrace, StanzaTrace } from './telemetry/traces.ts'
