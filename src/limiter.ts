/** Lets only some tasks run at the same time. The rest wait their turn in order. */
export class Limiter {
  private free: number
  private readonly waiting: (() => void)[] = []

  constructor(slots: number) {
    this.free = slots
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try {
      return await task()
    } finally {
      // The slot goes straight to the next one, so nobody that arrives now can take it.
      const next = this.waiting.shift()
      if (next) next()
      else this.free++
    }
  }
}
