const SLICE_MS = 4

/** Splits long work so that the messages of every session in the process do not wait for it. */
export class Pace {
  private startedAt = performance.now()

  async each<T>(items: Iterable<T>, action: (item: T) => void): Promise<void> {
    for (const item of items) {
      action(item)
      const pause = this.pause()
      if (pause) await pause
    }
  }

  /** Lets the rest go on if this has been working for long. Otherwise there is nothing to await. */
  pause(): Promise<void> | undefined {
    if (performance.now() - this.startedAt < SLICE_MS) return undefined
    return new Promise(resolve => {
      setImmediate(() => {
        this.startedAt = performance.now()
        resolve()
      })
    })
  }
}
