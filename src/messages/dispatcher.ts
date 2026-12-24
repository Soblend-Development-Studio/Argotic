export type Priority = 'high' | 'low' | 'normal'

export interface DispatchDetails {
  id: string
  chat: string
  priority: Priority
}

/** Decides when each message leaves, and sends it again if that can help. */
export interface Dispatcher {
  /** Resolves when messages can leave. Undefined if they already can. */
  ready(): Promise<void> | undefined
  /** `send` may be called more than once. */
  dispatch<T>(send: () => Promise<T>, details: DispatchDetails): Promise<T>
}

/** For devices that are always connected, like the simulated phones. */
export const directly: Dispatcher = { ready: () => undefined, dispatch: send => send() }
