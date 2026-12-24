/** What a benchmark can ask of the simulated server, which runs in another process. */
export interface Operations {
  describe(): { url: string; rootKey: string }
  /** Scans the QR code of a client with the phone that has this number. */
  link(number: string, qr: string): Promise<void>
  /** Takes turns writing to the bot. Each person waits for the answer before the next one writes. */
  converse(bot: string, people: readonly string[], turns: number): Promise<void>
  /** Encrypts messages for the bot without sending them, so that this is not measured. */
  prepareFlood(bot: string, people: readonly string[], count: number): Promise<void>
  /**
   * Sends them as fast as the bot acknowledges them, so that it always has some waiting. Resolves
   * when it has acknowledged the last one.
   */
  releaseFlood(bot: string): Promise<void>
  /** From now on accepts what the bot sends and goes no further with it. */
  absorb(count: number): void
  /** Resolves when the messages given to `absorb` have arrived. */
  absorbed(): Promise<void>
}

export type OperationName = keyof Operations

export interface Request {
  id: number
  name: OperationName
  args: unknown[]
}

export interface Response {
  id: number
  result?: unknown
  error?: string
}
