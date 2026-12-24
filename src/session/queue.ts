import { setImmediate as nextTurn } from 'node:timers/promises'
import type { BinaryNode } from '../binary/node.ts'

const MAX_WAITING = 512

export interface StanzaQueueHost {
  /**
   * Loads the records these stanzas need. It is called again after waiting, because some records
   * tell which others are needed, until it returns undefined.
   */
  prepare(stanzas: readonly BinaryNode[]): Promise<void> | undefined
  /** If it returns a promise, the rest wait for it. */
  process(stanza: BinaryNode): Promise<void> | undefined
  /** Everything that was waiting has been processed. */
  onIdle(): void
  /** Asks for fewer stanzas, or for more again. */
  onPressure(high: boolean): void
  onFailure(error: unknown): void
}

/**
 * Processes stanzas in the order they arrived. One that waits for the store holds the rest, which
 * use the pause to load what they need in a single request.
 */
export class StanzaQueue {
  private readonly host: StanzaQueueHost
  private waiting: BinaryNode[] = []
  private blocked = false
  private pressed = false
  /** Changes when the queue is cleared, so that an old wait cannot resume it. */
  private epoch = 0

  constructor(host: StanzaQueueHost) {
    this.host = host
  }

  push(stanza: BinaryNode): void {
    if (this.blocked) {
      this.waiting.push(stanza)
      if (this.waiting.length >= MAX_WAITING && !this.pressed) {
        this.pressed = true
        this.host.onPressure(true)
      }
      return
    }
    let wait = this.host.prepare([stanza])
    if (wait) this.waiting.push(stanza)
    else wait = this.host.process(stanza)
    if (wait) this.block(wait)
  }

  /**
   * Leaves a moment for the code that was waiting for an answer. Otherwise the reaction to a message
   * that comes in the same read as its acknowledgement would be known before `send` returns it.
   */
  yield(): void {
    if (!this.blocked) this.block(nextTurn())
  }

  clear(): void {
    this.epoch++
    this.waiting = []
    this.blocked = false
    this.pressed = false
  }

  private block(wait: Promise<void>): void {
    const { epoch } = this
    this.blocked = true
    wait.then(
      () => {
        if (epoch === this.epoch) this.advance()
      },
      (error: unknown) => {
        if (epoch === this.epoch) this.host.onFailure(error)
      }
    )
  }

  private advance(): void {
    const wait = this.host.prepare(this.waiting)
    if (wait) {
      this.block(wait)
      return
    }
    const ready = this.waiting
    for (const [index, stanza] of ready.entries()) {
      const pause = this.host.process(stanza)
      if (!pause) continue
      this.waiting = ready.slice(index + 1)
      this.block(pause)
      return
    }
    this.waiting = []
    this.blocked = false
    if (this.pressed) {
      this.pressed = false
      this.host.onPressure(false)
    }
    this.host.onIdle()
  }
}
