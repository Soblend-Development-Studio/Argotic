import type { TestContext } from 'node:test'
import type { BinaryNode } from '../../src/binary/node.ts'
import { Features, type FeatureEvents } from '../../src/client/features.ts'
import type { HistoryPart } from '../../src/history/history.ts'
import { directly } from '../../src/messages/dispatcher.ts'
import type { Emit } from '../../src/messages/events.ts'
import type { Query } from '../../src/session/queries.ts'
import type { Session, SessionOptions } from '../../src/session/session.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import type { MockServer } from '../../src/testing/server.ts'
import { createSession, pairSession, type TestSession } from './session.ts'

type EventName = keyof FeatureEvents
type EventOf<Name extends EventName> = FeatureEvents[Name][0]

/** A linked client that keeps what it receives. */
export interface Bot extends TestSession, Omit<Features, 'greet' | 'load' | 'refresh'> {
  phone: MockPhone
  /** Chats that arrived with the history. */
  past: HistoryPart[]
  events: { [Name in EventName]?: EventOf<Name>[] }
  /** The event number `index` of a kind, waiting for it if it has not happened. */
  event<Name extends EventName>(name: Name, index?: number): Promise<EventOf<Name>>
}

/** What the application does with each old chat. False if it does not want them. */
export interface BotOptions {
  history?: ((part: HistoryPart) => Promise<void>) | false
}

export function attachMessenger(
  test: TestSession,
  phone: MockPhone,
  { history = () => Promise.resolve() }: BotOptions = {}
): Bot {
  const events: Bot['events'] = {}
  const past: HistoryPart[] = []
  const emit: Emit<FeatureEvents> = (name, event) => {
    const list = (events[name] ??= []) as unknown[]
    list.push(event)
  }
  const features = new Features(test.session, {
    media: { isSecure: false },
    dispatcher: directly,
    emit,
    onHistory:
      history &&
      (part => {
        past.push(part)
        return history(part)
      }),
    onError: cause => test.errors.push(cause as never)
  })
  test.hooks.onOpen = () => features.greet()
  test.hooks.onDirty = subject => features.refresh(subject)
  const event = async <Name extends EventName>(name: Name, index = 0) => {
    const deadline = Date.now() + 3000
    for (;;) {
      const found = events[name]?.[index]
      if (found) return found
      if (Date.now() > deadline) throw new Error(`There was no "${name}" number ${index}`)
      await new Promise(resolve => setTimeout(resolve, 2))
    }
  }
  return Object.assign(features, test, { phone, past, events, event })
}

/** Collects the messages that a session sends from now on. */
export function recordSent(session: Session): BinaryNode[] {
  const sent: BinaryNode[] = []
  const { deliver } = session
  session.deliver = stanza => {
    sent.push(stanza)
    return deliver.call(session, stanza)
  }
  return sent
}

/** From now on, the answers to queries of these kinds do not arrive until `release` is called. */
export function holdAnswers(
  context: TestContext,
  session: Session,
  ...kinds: string[]
): { asked: string[]; release: () => void } {
  const asked: string[] = []
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const { query } = session
  context.mock.method(session, 'query', async (request: Query) => {
    asked.push(request.xmlns)
    const answer = await query.call(session, request)
    if (kinds.includes(request.xmlns)) await released
    return answer
  })
  return { asked, release }
}

/** Starts a client linked to a phone. */
export async function startBot(
  context: TestContext,
  server: MockServer,
  phone: MockPhone,
  options: Partial<SessionOptions> = {},
  wishes?: BotOptions
): Promise<Bot> {
  const bot = attachMessenger(createSession(context, server, options), phone, wishes)
  await pairSession(bot, phone)
  return bot
}

/** Starts again a client that was linked before, as a new process would do. */
export async function restartBot(
  context: TestContext,
  server: MockServer,
  phone: MockPhone,
  options: Partial<SessionOptions>
): Promise<Bot> {
  const bot = attachMessenger(createSession(context, server, options), phone)
  await Promise.all([bot.messenger.load(), bot.directory.load()])
  await bot.session.start()
  return bot
}
