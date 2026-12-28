import type { MediaFile } from '../media/file.ts'

export interface TextContent {
  type: 'text'
  text: string
  /** Preview of a link, as the sender saw it. */
  link: { url: string; title: string; description: string | undefined } | undefined
}

export interface ImageContent {
  type: 'image'
  caption: string | undefined
  width: number | undefined
  height: number | undefined
  viewOnce: boolean
  /** Small JPEG version. */
  thumbnail: Buffer | undefined
  file: MediaFile
}

export interface VideoContent {
  type: 'video'
  caption: string | undefined
  width: number | undefined
  height: number | undefined
  seconds: number | undefined
  /** Plays in a loop and without sound. */
  gif: boolean
  /** Round video recorded inside the chat. */
  note: boolean
  viewOnce: boolean
  thumbnail: Buffer | undefined
  file: MediaFile
}

export interface AudioContent {
  type: 'audio'
  /** Recorded inside the chat, instead of being an audio file. */
  voice: boolean
  seconds: number | undefined
  /** 64 volumes from 0 to 100. */
  waveform: Buffer | undefined
  viewOnce: boolean
  file: MediaFile
}

export interface DocumentContent {
  type: 'document'
  fileName: string | undefined
  caption: string | undefined
  pages: number | undefined
  thumbnail: Buffer | undefined
  file: MediaFile
}

export interface StickerContent {
  type: 'sticker'
  animated: boolean
  file: MediaFile
}

export interface LocationContent {
  type: 'location'
  latitude: number
  longitude: number
  name: string | undefined
  address: string | undefined
  /** The sender is sharing where they are while they move. */
  live: boolean
}

export interface ContactCard {
  name: string
  /** Phone numbers with only digits. */
  phones: string[]
  vcard: string
}

export interface ContactsContent {
  type: 'contacts'
  contacts: ContactCard[]
}

export interface PollContent {
  type: 'poll'
  question: string
  options: string[]
  /** How many options each person can choose. Zero means any number. */
  selectable: number
}

export interface EventContent {
  type: 'event'
  name: string
  description: string | undefined
  startsAt: Date | undefined
  endsAt: Date | undefined
  location: { latitude: number; longitude: number; name: string | undefined } | undefined
  joinLink: string | undefined
  cancelled: boolean
}

export interface GroupInviteContent {
  type: 'groupInvite'
  group: string
  name: string | undefined
  code: string
  expiresAt: Date | undefined
  caption: string | undefined
}

/** Announces images and videos that come next, each one in its message. */
export interface AlbumContent {
  type: 'album'
  images: number
  videos: number
}

/** Somebody pressed a button or chose from a list sent by a business. */
export interface ChoiceContent {
  type: 'choice'
  id: string
  label: string | undefined
}

/** A kind of message that has no representation here. All of it is in `message.raw`. */
export interface UnsupportedContent {
  type: 'unsupported'
  /** Name that the protocol gives to it, like `orderMessage`. */
  kind: string
}

export type MessageContent =
  | AlbumContent
  | AudioContent
  | ChoiceContent
  | ContactsContent
  | DocumentContent
  | EventContent
  | GroupInviteContent
  | ImageContent
  | LocationContent
  | PollContent
  | StickerContent
  | TextContent
  | UnsupportedContent
  | VideoContent
