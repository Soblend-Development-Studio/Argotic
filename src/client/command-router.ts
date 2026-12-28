import { isGroup, toJid } from '../binary/jid.ts'
import { BoundedMap } from '../bounded-map.ts'
import { ArgoticError } from '../errors.ts'
import type { Context, Middleware } from './middleware.ts'

/** Phones change the straight quotes for the curly ones while somebody writes. */
const WORDS = /["“”]([^"“”]*)["“”]|(\S+)/g
const MAX_COOLDOWNS = 10_000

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
  /** What goes after the name, such as `<number> [reason]`. Only to show it. */
  usage?: string
  /** Works only in groups. */
  groupsOnly?: boolean
  /** Works only in private chats. */
  privateOnly?: boolean
  /** Works only in groups, and for their administrators. */
  adminsOnly?: boolean
  /** Works only in the groups where this account is an administrator. */
  needsAdmin?: boolean
  /** Who can use it: their numbers, or a function that decides. This account always can. */
  allow?: readonly string[] | ((context: CommandContext) => boolean | Promise<boolean>)
  /** Seconds that each person has to wait to use it again. */
  cooldown?: number
}

export interface Command extends Omit<CommandOptions, 'aliases'> {
  readonly name: string
  readonly aliases: readonly string[]
}

/** Why a command did not run. */
export type CommandRefusal =
  | { reason: 'adminsOnly' | 'groupsOnly' | 'needsAdmin' | 'notAllowed' | 'privateOnly' }
  /** `seconds` is what is left to wait. */
  | { reason: 'cooldown'; seconds: number }

export interface CommandRouterOptions {
  /** By default, `/`. */
  prefix?: string | readonly string[]
  /** Called when somebody cannot use a command. Without it, there is no answer. */
  onRefused?: (context: CommandContext, refusal: CommandRefusal) => unknown
}

interface Entry {
  command: Command
  handler: CommandHandler
}

/**
 * Calls a function for each command that arrives in a message, such as `/ban 5215550001`. The rest
 * of the messages go on, also the ones with a command that does not exist.
 */
export class CommandRouter {
  private readonly prefixes: readonly string[]
  private readonly onRefused: CommandRouterOptions['onRefused']
  private readonly entries = new Map<string, Entry>()
  private readonly known: Command[] = []
  /** When each person can use each command again. */
  private readonly cooldowns = new BoundedMap<number>(MAX_COOLDOWNS)

  constructor(options: CommandRouterOptions | string | readonly string[] = {}) {
    const isPrefix = typeof options === 'string' || Array.isArray(options)
    const { prefix = '/', onRefused } = isPrefix
      ? { prefix: options as string | readonly string[] }
      : (options as CommandRouterOptions)
    this.prefixes = typeof prefix === 'string' ? [prefix] : prefix
    this.onRefused = onRefused
  }

  /** In the order they were added. */
  get commands(): readonly Command[] {
    return this.known
  }

  /** Adds a command. Capital letters do not matter. */
  command(name: string, handler: CommandHandler, options: CommandOptions = {}): this {
    const command: Command = { ...options, name, aliases: options.aliases ?? [] }
    for (const word of [name, ...command.aliases]) {
      const key = word.toLowerCase()
      if (!/^\S+$/.test(key)) {
        throw new ArgoticError('INVALID_ARGUMENT', `"${word}" is not valid as a command`)
      }
      if (this.entries.has(key)) {
        throw new ArgoticError('INVALID_ARGUMENT', `The command "${word}" already exists`)
      }
      this.entries.set(key, { command, handler })
    }
    this.known.push(command)
    return this
  }

  /** The list of commands, one per line, ready to be sent. */
  help(): string {
    const [prefix] = this.prefixes
    return this.known
      .map(({ name, usage, description }) => {
        const example = [prefix + name, usage].filter(Boolean).join(' ')
        return description ? `${example} - ${description}` : example
      })
      .join('\n')
  }

  /** What has to be given to `client.use`. */
  readonly middleware: Middleware = async (context, next) => {
    const { text = '' } = context.message
    const prefix = this.prefixes.find(prefix => text.startsWith(prefix))
    if (prefix === undefined) return next()
    const [, word = '', rest = ''] = /^(\S*)\s*(.*)$/s.exec(text.slice(prefix.length)) ?? []
    const entry = this.entries.get(word.toLowerCase())
    if (!entry) return next()
    const args = Array.from(rest.matchAll(WORDS), ([, quoted, plain]) => quoted ?? plain)
    const details: CommandContext = { ...context, command: word, args, rest }
    const refusal = await this.refusalOf(entry.command, details)
    if (refusal) await this.onRefused?.(details, refusal)
    else await entry.handler(details)
  }

  private async refusalOf(
    command: Command,
    context: CommandContext
  ): Promise<CommandRefusal | undefined> {
    const { client, message } = context
    const { chat, sender, fromMe } = message
    const { groupsOnly, privateOnly, adminsOnly, needsAdmin } = command
    if ((groupsOnly || adminsOnly || needsAdmin) && !isGroup(chat)) return { reason: 'groupsOnly' }
    if (privateOnly && isGroup(chat)) return { reason: 'privateOnly' }
    if (!fromMe && !(await isAllowed(command, context))) return { reason: 'notAllowed' }
    if (adminsOnly && !(await client.groups.isAdmin(chat, sender.jid))) {
      return { reason: 'adminsOnly' }
    }
    if (needsAdmin && !(await client.groups.isAdmin(chat))) return { reason: 'needsAdmin' }
    return this.startCooldown(command, context)
  }

  /** The last check, so that nobody has to wait because of something that they could not do. */
  private startCooldown(
    { name, cooldown }: Command,
    { client, message }: CommandContext
  ): CommandRefusal | undefined {
    if (!cooldown) return undefined
    const id = `${client.name} ${message.sender.jid} ${name}`
    const now = Date.now()
    const leftMs = (this.cooldowns.get(id) ?? 0) - now
    if (leftMs > 0) return { reason: 'cooldown', seconds: Math.ceil(leftMs / 1000) }
    this.cooldowns.set(id, now + cooldown * 1000)
    return undefined
  }
}

function isAllowed({ allow }: Command, context: CommandContext): boolean | Promise<boolean> {
  if (!allow) return true
  if (typeof allow === 'function') return allow(context)
  const { jid, lid } = context.message.sender
  return allow.some(person => {
    const wanted = toJid(person)
    return wanted === jid || wanted === lid
  })
}
