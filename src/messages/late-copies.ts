import { ArgoticError } from '../errors.ts'

/** WhatsApp Web does not look for the missing devices of a message for longer either. */
const MAX_DELAY_MS = 5 * 60 * 1000
const MAX_SETTLE_MS = 5000

/** Messages of a chat that some devices do not have yet. */
interface Line {
  /** Devices that have everything, and do not have to wait for what comes next. */
  readonly upToDate: ReadonlySet<string>
  last: Promise<void>
}

/**
 * A message leaves as soon as the phone of a person can read it, and the rest of the devices get
 * their copy when they can. What is sent in the meantime waits here for them too, so that each
 * device receives the messages of a chat in order.
 */
export class LateCopies {
  private readonly onError: (cause: unknown) => void
  private readonly lines = new Map<string, Line>()
  private reconnection = Promise.withResolvers<void>()

  constructor(onError: (cause: unknown) => void) {
    this.onError = onError
  }

  /** Whether a device still has to receive something that was sent to the chat before. */
  isBehind(chat: string, device: string): boolean {
    const line = this.lines.get(chat)
    return line !== undefined && !line.upToDate.has(device)
  }

  /** Calls `send` when its turn comes, and again if the connection is lost before it ends. */
  add(chat: string, upToDate: ReadonlySet<string>, send: () => Promise<void>): void {
    const line = this.lines.get(chat) ?? { upToDate, last: Promise.resolve() }
    const last = line.last
      .then(() => this.insist(send))
      .catch(this.onError)
      .then(() => {
        if (line.last === last) this.lines.delete(chat)
      })
    line.last = last
    this.lines.set(chat, line)
  }

  /** Has to be called on each connection. */
  resume(): void {
    this.reconnection.resolve()
    this.reconnection = Promise.withResolvers()
  }

  /** Resolves when no device is waiting, or after a few seconds. */
  async settle(): Promise<void> {
    if (this.lines.size === 0) return
    const { promise: expired, resolve } = Promise.withResolvers<void>()
    const timer = setTimeout(resolve, MAX_SETTLE_MS)
    await Promise.race([expired, Promise.all([...this.lines.values()].map(({ last }) => last))])
    clearTimeout(timer)
  }

  private async insist(send: () => Promise<void>): Promise<void> {
    const giveUpAt = Date.now() + MAX_DELAY_MS
    while (Date.now() < giveUpAt) {
      try {
        await send()
        return
      } catch (error) {
        if (!(error instanceof ArgoticError) || error.code !== 'CONNECTION_CLOSED') throw error
        await this.reconnection.promise
      }
    }
  }
}
