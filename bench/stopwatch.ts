type MaybePromise<T> = T | Promise<T>

/**
 * Runs an operation many times and returns what each one took, in microseconds. `keep` receives the
 * results, and is not measured.
 */
export async function timeEach<Result>(
  { warmUp, count }: { warmUp: number; count: number },
  run: (index: number) => MaybePromise<Result>,
  keep?: (result: Result) => void
): Promise<number[]> {
  const samples: number[] = []
  for (let index = 0; index < warmUp + count; index++) {
    const startedAt = performance.now()
    let result = run(index)
    // Waiting for what is not a promise would charge the wait to those who do not need it.
    if (result instanceof Promise) result = await result
    const elapsed = performance.now() - startedAt
    if (index >= warmUp) samples.push(elapsed * 1000)
    keep?.(result)
  }
  return samples
}

/** Goes on with a result, without waiting if it is already there. */
export function andThen<Value, Result>(
  value: MaybePromise<Value>,
  next: (value: Value) => MaybePromise<Result>
): MaybePromise<Result> {
  return value instanceof Promise ? value.then(next) : next(value)
}
