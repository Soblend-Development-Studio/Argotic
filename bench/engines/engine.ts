type MaybePromise<T> = T | Promise<T>

/** A node as every library writes it. */
export interface Stanza {
  tag: string
  attrs: Record<string, string>
  content: Stanza[] | Buffer | undefined
}

/** What a phone sends when somebody writes a text. */
export interface TextMessage {
  conversation: string
  messageContextInfo: {
    deviceListMetadata: {
      senderKeyHash: Uint8Array
      senderTimestamp: number
      recipientKeyHash: Uint8Array
      recipientTimestamp: number
    }
    deviceListMetadataVersion: number
    messageSecret: Uint8Array
  }
}

/** The parts of a library that can be measured on their own. */
export interface Engine {
  encodeNode(target: Stanza): MaybePromise<Uint8Array>
  decodeNode(bytes: Buffer): MaybePromise<unknown>
  encodeMessage(message: TextMessage): Uint8Array
  decodeMessage(bytes: Uint8Array): unknown
  createDevice(): Promise<Device>
}

/** Keys that a device publishes so that others can write to it. */
export interface Bundle {
  registrationId: number
  identityKey: Uint8Array
  signedPreKey: { id: number; publicKey: Uint8Array; signature: Uint8Array }
}

export interface Encrypted {
  type: 'msg' | 'pkmsg'
  body: Uint8Array
}

/**
 * The Signal state of a device, in the store in memory of its library. Each operation ends when the
 * new state is stored. People are private identifiers without a server, such as `90071992547`.
 */
export interface Device {
  readonly bundle: Bundle
  start(person: string, bundle: Bundle): MaybePromise<unknown>
  encrypt(person: string, plaintext: Buffer): MaybePromise<Encrypted>
  decrypt(person: string, message: Encrypted): MaybePromise<Uint8Array>
  /** `share` is what the others need to read this message and the ones that follow. */
  encryptForGroup(
    self: string,
    plaintext: Buffer
  ): MaybePromise<{ body: Uint8Array; share: Uint8Array }>
  acceptGroupKey(person: string, share: Uint8Array): MaybePromise<unknown>
  decryptFromGroup(person: string, body: Uint8Array): MaybePromise<Uint8Array>
}

export const GROUP = '120363000000000001@g.us'
