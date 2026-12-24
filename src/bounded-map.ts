/** A Map that forgets its oldest entries. */
export class BoundedMap<Value> extends Map<string, Value> {
  readonly #capacity: number

  constructor(capacity: number) {
    super()
    this.#capacity = capacity
  }

  override set(key: string, value: Value): this {
    super.set(key, value)
    if (this.size > this.#capacity) {
      const { value: oldest } = this.keys().next()
      this.delete(oldest!)
    }
    return this
  }
}
