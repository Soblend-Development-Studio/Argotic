/** Where a library keeps its state. In SQLite, each run has a folder of its own. */
export type Storage = { kind: 'memory' } | { kind: 'sqlite'; folder: string }

export interface ConnectOptions {
  /** Name of the session in the store. */
  session: string
  url: string
  rootKey: Buffer
  onQr(text: string): void
  /** Somebody wrote. */
  onText(chat: string, text: string): void
}

/** The same operations for every library, so that all of them receive the same load. */
export interface BenchClient {
  send(chat: string, text: string): Promise<unknown>
  close(): Promise<void>
}

/** Resolves when messages can be sent. */
export type Connect = (options: ConnectOptions) => Promise<BenchClient>
