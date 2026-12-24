import { STATUS_JID } from '../binary/jid.ts'
import type { Message } from '../messages/message.ts'
import type { Messenger } from '../messages/messenger.ts'
import type { OutgoingContent, SendOptions } from '../messages/outgoing.ts'

export type StatusOptions = Omit<SendOptions, 'expiresIn' | 'quote'>

/** What is published for 24 hours. The ones of others arrive as `status` events. */
export class Statuses {
  readonly #messenger: Messenger

  /** @internal */
  constructor(messenger: Messenger) {
    this.#messenger = messenger
  }

  /**
   * Publishes a status. WhatsApp does not know who should see it, so the first time `recipients` is
   * needed. After that, it goes to the same people unless others are given.
   */
  send(content: OutgoingContent, options?: StatusOptions): Promise<Message> {
    return this.#messenger.send(STATUS_JID, content, options)
  }
}
