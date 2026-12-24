/** Lets `capacity` things happen at once, and then one more as each part of the period goes by. */
export class TokenBucket {
  private readonly capacity: number
  private readonly periodMs: number
  private tokens: number
  private updatedAt = performance.now()

  constructor(capacity: number, periodMs: number) {
    this.capacity = capacity
    this.periodMs = periodMs
    this.tokens = capacity
  }

  /** Takes a token, or returns how many milliseconds are left until there is one. */
  take(): number {
    const now = performance.now()
    const earned = ((now - this.updatedAt) * this.capacity) / this.periodMs
    this.tokens = Math.min(this.capacity, this.tokens + earned)
    this.updatedAt = now
    if (this.tokens < 1) return Math.ceil(((1 - this.tokens) * this.periodMs) / this.capacity)
    this.tokens--
    return 0
  }
}
