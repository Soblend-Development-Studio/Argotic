export type MaybePromise<T> = T | Promise<T>

/** Kinds of records a session keeps. */
export const COLLECTIONS = [
  'account',
  'app-state',
  'app-state-key',
  'app-state-value',
  'chat-timer',
  'devices',
  'group',
  'group-key',
  'group-key-holders',
  'history',
  'lid',
  'message-secret',
  'phone',
  'prekey',
  'sender-key',
  'sent-message',
  'signal-session',
  'trust-token',
  'username'
] as const

export type Collection = (typeof COLLECTIONS)[number]

export interface StoreWrite {
  readonly collection: Collection
  readonly id: string
  /** Undefined deletes the record. */
  readonly value: Uint8Array | undefined
}

/**
 * Keeps the state of any number of sessions as opaque bytes. Every method may answer right away or
 * with a promise; answering right away saves a turn of the event loop per message.
 */
export interface Store {
  /** Values in the order of `ids`, undefined for the ones that do not exist. */
  get(
    session: string,
    collection: Collection,
    ids: readonly string[]
  ): MaybePromise<(Buffer | undefined)[]>
  list(session: string, collection: Collection): MaybePromise<Map<string, Buffer>>
  /** Applies every write or none. */
  commit(session: string, writes: readonly StoreWrite[]): MaybePromise<void>
  /** Deletes everything about a session. */
  clear(session: string): MaybePromise<void>
  /** Names of the sessions with something stored. */
  sessions(): MaybePromise<string[]>
  close(): MaybePromise<void>
}
