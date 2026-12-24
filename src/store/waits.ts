/**
 * What is read from a store may be there already, and then there is nothing to wait for. This joins
 * several reads and keeps that property, because awaiting always costs a turn of the event loop.
 */
export function joinWaits(
  waits: readonly (Promise<void> | undefined)[]
): Promise<void> | undefined {
  const pending = waits.filter(wait => wait !== undefined)
  if (pending.length <= 1) return pending[0]
  return Promise.all(pending).then(() => undefined)
}
