import { fork } from 'node:child_process'
import { once } from 'node:events'

/** The slowest case takes a minute. A client that loses its connection would wait for ever. */
const TIME_LIMIT_MS = 10 * 60_000

/** Runs a module of this folder in a new process and returns what it gives to `finishWith`. */
export async function runModule<Result>(file: string, args: readonly string[]): Promise<Result> {
  const child = fork(new URL(file, import.meta.url), args, {
    // Node.js 22 warns that its SQLite is experimental.
    execArgv: ['--expose-gc', '--no-warnings'],
    timeout: TIME_LIMIT_MS
  })
  let result: { value: Result } | undefined
  child.once('message', value => {
    result = { value: value as Result }
    child.disconnect()
  })
  const [code] = (await once(child, 'exit')) as [number]
  if (!result) throw new Error(`${file} ${args.slice(0, 2).join(' ')} ended with code ${code}`)
  return result.value
}

/** Ends this process. By itself it might not end, because some libraries leave timers behind. */
export function finishWith(result: unknown): void {
  process.once('disconnect', () => process.exit())
  process.send!(result)
}
