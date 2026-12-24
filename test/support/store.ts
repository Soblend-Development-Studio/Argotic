import { setTimeout as sleep } from 'node:timers/promises'
import type { Store } from '../../src/store/store.ts'

/** Answers as a database over the network would do: later, and not always after the same time. */
export function slowStore(store: Store): Store {
  let calls = 0
  const wait = () => sleep(++calls % 4)
  return {
    get: async (...args) => {
      await wait()
      return store.get(...args)
    },
    list: async (...args) => {
      await wait()
      return store.list(...args)
    },
    commit: async (...args) => {
      await wait()
      return store.commit(...args)
    },
    clear: async session => store.clear(session),
    sessions: async () => store.sessions(),
    close: async () => store.close()
  }
}
