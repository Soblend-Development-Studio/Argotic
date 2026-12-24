import { ArgoticError } from '../errors.ts'
import type { Collection, Store, StoreWrite } from './store.ts'

const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 30_000

type Batch = Map<string, StoreWrite>

export interface JournalHost {
  onError(error: ArgoticError): void
}

/**
 * Orders the writes of a session. Only one commit runs at a time, and what is written meanwhile
 * travels together in the next one, so records cannot be overwritten by an older version.
 */
export class Journal {
  private readonly store: Store
  private readonly session: string
  private readonly host: JournalHost
  private next: Batch = new Map()
  private actions: (() => void)[] = []
  private running: Batch | undefined
  private isClosed = false
  private failures = 0

  constructor(store: Store, session: string, host: JournalHost) {
    this.store = store
    this.session = session
    this.host = host
  }

  /** Records a write. Undefined deletes the record. */
  put(collection: Collection, id: string, value: Uint8Array | undefined): void {
    this.next.set(keyOf(collection, id), { collection, id, value })
  }

  /** The write of this record that has not reached the store yet, if there is one. */
  pending(collection: Collection, id: string): StoreWrite | undefined {
    const key = keyOf(collection, id)
    return this.next.get(key) ?? this.running?.get(key)
  }

  /** Runs `action` once everything written until now is stored. */
  afterCommit(action: () => void): void {
    this.actions.push(action)
  }

  /** Starts a commit. If the store is synchronous, everything is done when this returns. */
  flush(): void {
    while (!this.isClosed && !this.running && (this.next.size > 0 || this.actions.length > 0)) {
      const batch = this.next
      const actions = this.actions
      this.next = new Map()
      this.actions = []
      if (batch.size > 0 && !this.commit(batch, actions)) return
      for (const action of actions) action()
    }
  }

  /** Resolves when everything written until now is stored. */
  settled(): Promise<void> {
    return new Promise(resolve => {
      this.afterCommit(resolve)
      this.flush()
    })
  }

  /**
   * Resolves when everything written until now is stored, and from then on leaves the store alone.
   * Something may still be ending in the background, and what it writes waits until `open`.
   */
  close(): Promise<void> {
    return new Promise(resolve => {
      this.afterCommit(() => {
        this.isClosed = true
        resolve()
      })
      this.flush()
    })
  }

  open(): void {
    this.isClosed = false
    this.flush()
  }

  /** Returns whether the commit ended successfully during the call. */
  private commit(batch: Batch, actions: (() => void)[]): boolean {
    let result: void | Promise<void>
    try {
      result = this.store.commit(this.session, [...batch.values()])
    } catch (error) {
      this.running = batch
      this.recover(error, actions)
      return false
    }
    if (!result) {
      this.failures = 0
      return true
    }
    this.running = batch
    result.then(
      () => {
        this.failures = 0
        this.running = undefined
        for (const action of actions) action()
        this.flush()
      },
      (error: unknown) => this.recover(error, actions)
    )
    return false
  }

  /** Keeps the writes of a failed commit, below the newer ones, and tries again later. */
  private recover(cause: unknown, actions: (() => void)[]): void {
    const wait = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** this.failures++)
    this.host.onError(
      new ArgoticError('STORE_FAILED', `The store rejected a commit. Retrying in ${wait} ms`, {
        cause
      })
    )
    setTimeout(() => {
      this.next = new Map([...this.running!, ...this.next])
      this.actions = [...actions, ...this.actions]
      this.running = undefined
      this.flush()
    }, wait)
  }
}

function keyOf(collection: Collection, id: string): string {
  return `${collection}/${id}`
}
