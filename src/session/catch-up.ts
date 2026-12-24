import type { BinaryNode } from '../binary/node.ts'

const BATCH_SIZE = 100
const QUIET_MS = 100

/**
 * After a login the server holds everything that arrived while the device was away, and what arrives
 * from then on, and delivers it in batches that have to be asked for.
 */
export class OfflineCatchUp {
  private readonly requestBatch: (size: number) => void
  private timer: NodeJS.Timeout | undefined
  private active = false
  private received = 0

  constructor(requestBatch: (size: number) => void) {
    this.requestBatch = requestBatch
  }

  start(): void {
    this.active = true
    this.request()
  }

  note(stanza: BinaryNode): void {
    if (!this.active || stanza.attrs.offline === undefined) return
    if (++this.received >= BATCH_SIZE) this.request()
    else this.timer?.refresh()
  }

  stop(): void {
    this.active = false
    clearTimeout(this.timer)
  }

  /** A batch may come short, so a pause also counts as its end. */
  private request(): void {
    this.received = 0
    this.requestBatch(BATCH_SIZE)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.request(), QUIET_MS)
  }
}
