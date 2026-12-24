import type { proto } from '../proto/index.ts'
import type { DecryptFailure } from '../errors.ts'
import type { MessageContent } from './content.ts'
import type { Message, MessageRef } from './message.ts'
import type { Person } from './person.ts'

/** Something that happened to a message that was sent before. */
interface MessageChange {
  chat: string
  /** The message that changed. */
  target: MessageRef
  /** Who did it. */
  sender: Person
  /** It was done from another device of this account. */
  fromMe: boolean
  timestamp: Date
}

export interface MessageEdit extends MessageChange {
  content: MessageContent
  text: string | undefined
  raw: proto.Message
}

export type MessageDeletion = MessageChange

export interface Reaction extends MessageChange {
  /** Undefined when the reaction was removed. */
  emoji: string | undefined
}

export interface PollVote extends MessageChange {
  /** Every option chosen now by this person. Empty when the vote was withdrawn. */
  options: string[]
}

/** Whether somebody comes to an event. */
export type EventAnswer = 'going' | 'maybe' | 'notGoing'

export interface EventResponse extends MessageChange {
  response: EventAnswer
  extraGuests: number
}

export interface MessagePin extends MessageChange {
  pinned: boolean
}

export interface Receipt {
  chat: string
  ids: string[]
  /** Who received, read or played the messages. */
  sender: Person
  /** Another device of this account did it. */
  fromMe: boolean
  status: 'delivered' | 'played' | 'read'
  timestamp: Date
}

/** A message that this device cannot read. Another copy has been requested if that can help. */
export interface UndecryptableMessage extends MessageRef {
  sender: Person
  timestamp: Date
  /** `unavailable` means that WhatsApp did not send the content to this device. */
  reason: DecryptFailure | 'unavailable'
}

/** Somebody changed how long the messages of a private chat last. */
export interface DisappearingTimer {
  chat: string
  sender: Person
  fromMe: boolean
  timestamp: Date
  /** Zero when messages stop disappearing. */
  seconds: number
}

export interface MessagingEvents {
  /** Somebody wrote in private or in a group. */
  message: [message: Message]
  /** Somebody published a status. */
  status: [status: Message]
  /** There is something new in a channel. */
  post: [post: Message]
  edit: [edit: MessageEdit]
  delete: [deletion: MessageDeletion]
  reaction: [reaction: Reaction]
  /** Votes can only be read if this session received the poll. */
  pollVote: [vote: PollVote]
  /** Like votes, answers can only be read if this session received the event. */
  eventResponse: [response: EventResponse]
  pin: [pin: MessagePin]
  receipt: [receipt: Receipt]
  undecryptable: [message: UndecryptableMessage]
  disappearingTimer: [timer: DisappearingTimer]
}

/** Emits any of the events. What can emit more of them also serves where fewer are needed. */
export type Emit<Events extends Record<keyof Events, unknown[]>> = (
  ...event: { [Name in keyof Events]: [name: Name, ...args: Events[Name]] }[keyof Events]
) => void
