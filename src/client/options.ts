import { ArgoticError } from '../errors.ts'
import type { Converter } from '../media/converter.ts'
import type { MediaOptions } from '../media/media.ts'
import {
  DEFAULT_VERSION,
  fetchLatestVersion,
  type Browser,
  type Version
} from '../session/login.ts'
import type { ReconnectPolicy, SessionOptions } from '../session/session.ts'
import type { Store } from '../store/store.ts'
import { WHATSAPP_CHAT_URL } from '../transport/connection.ts'
import type { DialOptions } from '../transport/dial.ts'
import type { QueueOptions } from './send-queue.ts'

const DEFAULT_QUEUE: QueueOptions = { concurrency: 64, capacity: 10_000, retries: 5 }
const DEFAULT_RECONNECT: ReconnectPolicy = {
  attempts: Infinity,
  minDelayMs: 500,
  maxDelayMs: 60_000
}

export interface ClientOptions extends DialOptions {
  /** Where the keys of the account are kept, and everything else that has to survive a restart. */
  store: Store
  /** Name of the session in the store, which can have many. By default, `main`. */
  session?: string
  /** How the phone shows this client in its list of linked devices. */
  device?: { name?: string; browser?: Browser }
  /** Appear online. The phone of the account does not show notifications in the meantime. */
  online?: boolean
  /**
   * Which of the old messages arrive as `history` events when the client is linked: none of them, the
   * ones of the last months or all of them. By default, none.
   */
  history?: 'full' | 'off' | 'recent'
  /**
   * Makes stickers from any image, thumbnails and voice messages. `sharpConverter` of
   * `argotic/converter` is one. Without it, files are sent as they are.
   */
  converter?: Converter
  /** Pace of what is sent, and what happens when it cannot be sent. */
  queue?: Partial<QueueOptions>
  /** By default it never gives up, and waits up to a minute between attempts. */
  reconnect?: Partial<ReconnectPolicy>
  /** How long to wait for each answer of the server. By default, 30 seconds. */
  queryTimeoutMs?: number
  /** How long to wait for the connection to be established. By default, 20 seconds. */
  connectTimeoutMs?: number
  /** Version of WhatsApp Web to declare. If the server does not accept it, the current one is used. */
  version?: Version
  /** Another server, such as the `MockServer` of `argotic/testing`. */
  server?: { url: string; rootKey: Uint8Array }
}

export interface ResolvedOptions {
  session: SessionOptions
  queue: QueueOptions
  media: MediaOptions
  converter: Converter | undefined
  isOnline: boolean
  wantsHistory: boolean
}

export function resolveOptions(options: ClientOptions): ResolvedOptions {
  const { store, session = 'main', device = {}, history = 'off', proxy, ca, server } = options
  const { queryTimeoutMs = 30_000, connectTimeoutMs = 20_000, version = DEFAULT_VERSION } = options
  const queue = { ...DEFAULT_QUEUE, ...options.queue }
  const reconnect = { ...DEFAULT_RECONNECT, ...options.reconnect }
  // Whoever writes in JavaScript has no types to notice it.
  if (typeof (store as Partial<Store> | undefined)?.commit !== 'function') {
    throw new ArgoticError('INVALID_ARGUMENT', 'The option "store" is missing')
  }
  if (session === '') throw new ArgoticError('INVALID_ARGUMENT', 'The session needs a name')
  atLeast(1, queue.concurrency, 'queue.concurrency')
  atLeast(1, queue.capacity, 'queue.capacity')
  atLeast(0, queue.retries, 'queue.retries')
  if (queue.rate) {
    atLeast(1, queue.rate.messages, 'queue.rate.messages')
    atLeast(0.001, queue.rate.seconds, 'queue.rate.seconds')
  }
  atLeast(1, queryTimeoutMs, 'queryTimeoutMs')
  atLeast(1, connectTimeoutMs, 'connectTimeoutMs')
  atLeast(0, reconnect.attempts, 'reconnect.attempts')
  atLeast(1, reconnect.minDelayMs, 'reconnect.minDelayMs')
  atLeast(reconnect.minDelayMs, reconnect.maxDelayMs, 'reconnect.maxDelayMs')

  const { url = WHATSAPP_CHAT_URL, rootKey } = server ?? {}
  const dialing = { proxy, ca }
  return {
    session: {
      name: session,
      store,
      device: {
        version,
        name: device.name ?? 'Argotic',
        browser: device.browser ?? 'chrome',
        fullHistory: history === 'full'
      },
      target: { ...dialing, url, rootKey, timeoutMs: connectTimeoutMs },
      queryTimeoutMs,
      reconnect,
      findVersion: () => fetchLatestVersion(dialing)
    },
    queue,
    media: { ...dialing, isSecure: url.startsWith('wss:') },
    converter: options.converter,
    isOnline: options.online ?? false,
    wantsHistory: history !== 'off'
  }
}

function atLeast(minimum: number, value: number, name: string): void {
  if (value >= minimum) return
  throw new ArgoticError('INVALID_ARGUMENT', `The option "${name}" cannot be less than ${minimum}`)
}
