import { ArgoticError } from '../errors.ts'
import type { Context, Middleware } from './middleware.ts'

/** Phones change the straight quotes for the curly ones while somebody writes. */
const WORDS = /["“”]([^"“”]*)["“”]|(\S+)/g

export interface CommandContext extends Context {
  /** The name that was used, which can be an alias. */
  readonly command: string
  /** The words after the command. What goes between quotes is only one. */
  readonly args: readonly string[]
  /** Everything after the command, as it was written. */
  readonly rest: string
}

export type CommandHandler = (context: CommandContext) => unknown

export interface CommandOptions {
  aliases?: readonly string[]
  /** To show it in a list of commands. */
  description?: string
}

export interface Command extends Required<Pick<CommandOptions, 'aliases'>> {
  readonly name: string
  readonly description: string | undefined
}

/**
 * Calls a function for each command that arrives in a message, such as `/ban 5215550001`. The rest
 * of the messages go on, also the ones with a command that does not exist.
 */
export class CommandRouter {
  private readonly prefixes: readonly string[]
  private readonly handlers = new Map<string, CommandHandler>()
  private readonly known: Command[] = []

  constructor(prefix: string | readonly string[] = '/') {
    this.prefixes = typeof prefix === 'string' ? [prefix] : prefix
  }

  /** In the order they were added. */
  get commands(): readonly Command[] {
    return this.known
  }

  /** Adds a command. Capital letters do not matter. */
  command(name: string, handler: CommandHandler, options: CommandOptions = {}): this {
    const { aliases = [], description } = options
    for (const word of [name, ...aliases]) {
      const key = word.toLowerCase()
      if (!/^\S+$/.test(key)) {
        throw new ArgoticError('INVALID_ARGUMENT', `"${word}" is not valid as a command`)
      }
      if (this.handlers.has(key)) {
        throw new ArgoticError('INVALID_ARGUMENT', `The command "${word}" already exists`)
      }
      this.handlers.set(key, handler)
    }
    this.known.push({ name, aliases, description })
    return this
  }

  /** What has to be given to `client.use`. */
  readonly middleware: Middleware = (context, next) => {
    const { text = '' } = context.message
    const prefix = this.prefixes.find(prefix => text.startsWith(prefix))
    if (prefix === undefined) return next()
    const [, command = '', rest = ''] = /^(\S*)\s*(.*)$/s.exec(text.slice(prefix.length)) ?? []
    const handler = this.handlers.get(command.toLowerCase())
    if (!handler) return next()
    const args = Array.from(rest.matchAll(WORDS), ([, quoted, word]) => quoted ?? word)
    return handler({ ...context, command, args, rest })
  }
}
