import { messageType } from './codec.ts'
import type * as proto from './types.ts'

export type { proto }
export type { Int64 } from './types.ts'
export { decode, encode, messageType, type MessageType } from './codec.ts'
export { decodeParts, splitFields, splitStream, type RawField } from './parts.ts'

export const AdvDeviceIdentity = messageType<proto.ADVDeviceIdentity>('ADVDeviceIdentity')
export const AdvKeyIndexList = messageType<proto.ADVKeyIndexList>('ADVKeyIndexList')
export const AdvSignedDeviceIdentity = messageType<proto.ADVSignedDeviceIdentity>(
  'ADVSignedDeviceIdentity'
)
export const AdvSignedDeviceIdentityHmac = messageType<proto.ADVSignedDeviceIdentityHMAC>(
  'ADVSignedDeviceIdentityHMAC'
)
export const AdvSignedKeyIndexList =
  messageType<proto.ADVSignedKeyIndexList>('ADVSignedKeyIndexList')
export const CertChain = messageType<proto.CertChain>('CertChain')
export const NoiseCertificateDetails = messageType<proto.CertChain.NoiseCertificate.Details>(
  'CertChain.NoiseCertificate.Details'
)
export const ClientPayload = messageType<proto.ClientPayload>('ClientPayload')
export const Conversation = messageType<proto.Conversation>('Conversation')
export const DeviceProps = messageType<proto.DeviceProps>('DeviceProps')
export const EventResponseMessage = messageType<proto.Message.EventResponseMessage>(
  'Message.EventResponseMessage'
)
export const ExternalBlobReference =
  messageType<proto.ExternalBlobReference>('ExternalBlobReference')
export const HandshakeMessage = messageType<proto.HandshakeMessage>('HandshakeMessage')
export const HistorySync = messageType<proto.HistorySync>('HistorySync')
export const HistorySyncMsg = messageType<proto.HistorySyncMsg>('HistorySyncMsg')
export const HistorySyncNotification = messageType<proto.Message.HistorySyncNotification>(
  'Message.HistorySyncNotification'
)
export const LidMigrationPayload = messageType<proto.LIDMigrationMappingSyncPayload>(
  'LIDMigrationMappingSyncPayload'
)
export const MediaRetryNotification =
  messageType<proto.MediaRetryNotification>('MediaRetryNotification')
export const Message = messageType<proto.Message>('Message')
export const PollVoteMessage = messageType<proto.Message.PollVoteMessage>('Message.PollVoteMessage')
export const ReactionMessage = messageType<proto.Message.ReactionMessage>('Message.ReactionMessage')
export const ServerErrorReceipt = messageType<proto.ServerErrorReceipt>('ServerErrorReceipt')
export const SyncActionData = messageType<proto.SyncActionData>('SyncActionData')
export const SyncdMutations = messageType<proto.SyncdMutations>('SyncdMutations')
export const SyncdPatch = messageType<proto.SyncdPatch>('SyncdPatch')
export const SyncdSnapshot = messageType<proto.SyncdSnapshot>('SyncdSnapshot')
export const VerifiedNameDetails = messageType<proto.VerifiedNameCertificate.Details>(
  'VerifiedNameCertificate.Details'
)
export const VerifiedNameCertificate = messageType<proto.VerifiedNameCertificate>(
  'VerifiedNameCertificate'
)
export const WebMessageInfo = messageType<proto.WebMessageInfo>('WebMessageInfo')
