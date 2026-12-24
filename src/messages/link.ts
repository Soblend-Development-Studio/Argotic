import type { BinaryNode } from '../binary/node.ts'
import type { AddressBook } from '../session/addresses.ts'
import type { DeviceDirectory } from '../session/devices.ts'
import type { Ask } from '../session/usync.ts'
import type { KeyRing } from '../signal/keyring.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { SessionStore } from '../store/session-store.ts'

/** What messages need from the device they are sent and received with. A Session is one. */
export interface Link {
  readonly account: LinkAccount
  readonly keyRing: KeyRing
  readonly addresses: AddressBook
  readonly devices: DeviceDirectory
  readonly storage: SessionStore
  readonly ask: Ask
  /** Clock of the server, in milliseconds. */
  readonly now: number
  /** Sends right away. Throws if there is no connection. */
  send(stanza: BinaryNode): void
  /** Sends once everything written until now is stored, if the connection is still there. */
  reply(stanza: BinaryNode): void
  /** Like `reply`, and resolves with the acknowledgement of the server. */
  deliver(stanza: BinaryNode): Promise<BinaryNode>
  acknowledge(stanza: BinaryNode, error?: number): void
  /** The account has another name, which its messages carry from now on. */
  rename(name: string): void
  /** Our keys, with a one-time key that nobody else will receive. */
  issueBundle(): PreKeyBundle
}

export interface LinkAccount {
  /** This device by phone number. */
  readonly jid: string
  /** This device by private identifier. */
  readonly lid: string | undefined
  readonly name?: string
  /** Proof that the phone authorised this device. The phone itself has none. */
  readonly deviceIdentity?: Buffer
}
