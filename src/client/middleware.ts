import { ArgoticError } from '../errors.ts'
import type { Message } from '../messages/message.ts'
import type { Client } from './client.ts'

/**
 * What a middleware leaves for the ones that follow. Add here what yours leave, so that the rest
 * know about it:
 *
 * ```ts
 * declare module 'argotic' {
 *   interface ContextState {
 *     customer?: Customer
 *   }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ContextState {}

/** A message on its way to the listeners. */
export interface Context {
  readonly client: Client
  readonly message: Message
  readonly state: ContextState
}

/** Goes on with the next middleware, and resolves when it and all that follow have finished. */
export type Next = () => Promise<void>

/** If it does not call `next`, the message goes no further. */
export type Middleware = (context: Context, next: Next) => unknown

/** Runs each middleware around the ones that follow it, and `last` in the middle of all of them. */
export function runMiddleware(
  chain: readonly Middleware[],
  context: Context,
  last: () => void
): Promise<void> {
  const run = async (index: number): Promise<void> => {
    if (index === chain.length) {
      last()
      return
    }
    let wasCalled = false
    await chain[index](context, async () => {
      if (wasCalled) {
        throw new ArgoticError('INVALID_ARGUMENT', 'A middleware called next() more than once')
      }
      wasCalled = true
      await run(index + 1)
    })
  }
  return run(0)
}
