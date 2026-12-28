import type { StickerLook } from '../media/converter.ts'
import type { MediaSource } from '../media/source.ts'
import type { StickerCredits } from '../media/sticker-file.ts'
import type { proto } from '../proto/index.ts'
import type { Priority } from './dispatcher.ts'
import type { Message, MessageRef } from './message.ts'

export interface OutgoingText {
  text: string
  /** People mentioned in the text as `@` followed by their number. */
  mentions?: readonly string[]
  /** Card that is shown over the text. The address must also be in the text. */
  preview?: { url: string; title: string; description?: string; thumbnail?: Uint8Array }
  /** Colour behind the text of a status, such as `#128C7E`. */
  background?: string
}

export interface Captioned {
  caption?: string
  /** People mentioned in the caption as `@` followed by their number. */
  mentions?: readonly string[]
}

export interface Illustrated {
  /**
   * Small JPEG, of about 100 pixels, that is shown until the file is downloaded. The option
   * `converter` of the client makes the ones of images and videos.
   */
  thumbnail?: Uint8Array
}

/** What is not given is read from the file, if its format is known. */
export interface OutgoingImage extends Captioned, Illustrated {
  image: MediaSource
  mimeType?: string
  width?: number
  height?: number
  /** Can only be opened once. */
  viewOnce?: boolean
}

export interface OutgoingVideo extends Captioned, Illustrated {
  video: MediaSource
  mimeType?: string
  width?: number
  height?: number
  seconds?: number
  viewOnce?: boolean
  /** Plays in a loop and without sound. It is still a video: WhatsApp does not move GIF files. */
  gif?: boolean
  /** Round, as the ones recorded inside the chat. */
  note?: boolean
}

export interface OutgoingAudio {
  audio: MediaSource
  mimeType?: string
  seconds?: number
  viewOnce?: boolean
  /**
   * Shown as recorded inside the chat. Only Ogg with Opus plays on every phone, and a `converter`
   * with FFmpeg turns the rest into it.
   */
  voice?: boolean
  /** 64 volumes from 0 to 100. */
  waveform?: Uint8Array
}

export interface OutgoingDocument extends Captioned, Illustrated {
  document: MediaSource
  mimeType?: string
  fileName?: string
  pages?: number
}

export interface OutgoingSticker extends StickerCredits, StickerLook {
  /** WebP of 512 by 512 pixels. With the option `converter` of the client, any image. */
  sticker: MediaSource
  animated?: boolean
}

export interface OutgoingLocation {
  location: { latitude: number; longitude: number; name?: string; address?: string; url?: string }
}

export interface OutgoingContacts {
  contacts: readonly { name: string; phone: string; organization?: string }[]
}

export interface OutgoingPoll {
  poll: {
    question: string
    options: readonly string[]
    /** How many options each person can choose. One by default; zero means any number. */
    selectable?: number
  }
}

export interface OutgoingEvent {
  event: {
    name: string
    description?: string
    startsAt: Date
    endsAt?: Date
    location?: { latitude: number; longitude: number; name?: string }
  }
}

export interface OutgoingGroupInvite {
  invite: { group: string; name: string; code: string; expiresAt: Date; caption?: string }
}

export interface OutgoingForward {
  forward: Pick<Message, 'raw'>
}

/** For what has no shortcut here. It is sent as it is. */
export interface OutgoingRaw {
  raw: proto.Message
}

export type OutgoingMedia =
  OutgoingAudio | OutgoingDocument | OutgoingImage | OutgoingSticker | OutgoingVideo

/** What can go in an album. */
export type AlbumItem = OutgoingImage | OutgoingVideo

export type OutgoingContent =
  | string
  | OutgoingContacts
  | OutgoingEvent
  | OutgoingForward
  | OutgoingGroupInvite
  | OutgoingLocation
  | OutgoingMedia
  | OutgoingPoll
  | OutgoingRaw
  | OutgoingText

export interface SendOptions {
  /** Message being answered. */
  quote?: MessageRef
  /** Seconds that the message lasts, for chats with disappearing messages. */
  expiresIn?: number
  /** Whether it goes before or after others that are waiting to be sent. */
  priority?: Priority
  /**
   * Identifies the message in the chat, for example with the number of an order. However many times
   * it is sent with the same key, also from another process, whoever receives it sees it once.
   */
  idempotencyKey?: string
  /** Id of the message. By default, a random one, or one that comes from `idempotencyKey`. */
  id?: string
  /**
   * With false, it does not wait for WhatsApp to say that it has the message: the promise resolves
   * when it leaves. If something goes wrong after that, it is an `error` event. By default, true.
   */
  waitForServer?: boolean
  /** Who can see a status. By default, the same people as the previous one. */
  recipients?: readonly string[]
}
