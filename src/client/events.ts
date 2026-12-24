import type { AccountEvents } from '../account/events.ts'
import type { ChannelEvents } from '../channels/events.ts'
import type { GroupEvents } from '../groups/events.ts'
import type { HistoryPart } from '../history/history.ts'
import type { MessagingEvents } from '../messages/events.ts'
import type { Person } from '../messages/person.ts'
import type { QrCode } from '../session/pairing.ts'
import type { ConnectionState } from '../session/session.ts'

/** The account that a client is linked to. */
export interface OwnAccount extends Omit<Person, 'username'> {
  /** What the phone is, as WhatsApp calls it: `android`, `iphone`, `smba`… */
  platform: string | undefined
  businessName: string | undefined
}

export interface ClientEvents extends AccountEvents, ChannelEvents, GroupEvents, MessagingEvents {
  connection: [state: ConnectionState]
  /** Text to show as a QR code. Another one comes when the phone stops accepting it. */
  qr: [code: QrCode]
  /** Somebody linked this client to their account. */
  paired: [account: OwnAccount]
  /** Everything that arrived while the client was away has been delivered. */
  caughtUp: []
  /** Somebody installed WhatsApp again, or is using another phone. */
  identity: [person: Person]
  /**
   * A chat as it was before the client was linked, and as much of it as the phone sent. The next
   * one waits until every listener finishes, so the history never has to fit in memory.
   */
  history: [part: HistoryPart]
  /** A listener or a middleware failed, or something that nobody was waiting for. */
  error: [error: Error]
}
