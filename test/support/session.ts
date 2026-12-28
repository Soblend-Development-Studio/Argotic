import type { TestContext } from 'node:test'
import type { ArgoticError } from '../../src/errors.ts'
import { DEFAULT_VERSION } from '../../src/session/login.ts'
import type { QrCode } from '../../src/session/pairing.ts'
import {
  Session,
  type ConnectionState,
  type SessionHandler,
  type SessionOptions
} from '../../src/session/session.ts'
import { memoryStore } from '../../src/store/memory.ts'
import type { MockPhone } from '../../src/testing/phone.ts'
import { MockServer } from '../../src/testing/server.ts'

export interface TestSession {
  session: Session
  states: ConnectionState[]
  errors: ArgoticError[]
  /** Resolves with the next QR code. */
  qr: Promise<QrCode>
  log: string[]
  /** What the client does when these things happen. */
  hooks: { onOpen?: () => void; onDirty?: (subject: string) => void }
}

export async function startServer(context: TestContext): Promise<MockServer> {
  const server = await MockServer.start()
  context.after(() => server.stop())
  return server
}

export function createSession(
  context: TestContext,
  server: Pick<MockServer, 'rootKey' | 'url'>,
  overrides: Partial<SessionOptions> = {},
  handler: Partial<SessionHandler> = {}
): TestSession {
  const states: ConnectionState[] = []
  const errors: ArgoticError[] = []
  const log: string[] = []
  const hooks: TestSession['hooks'] = {}
  const qr = Promise.withResolvers<QrCode>()
  const session = new Session(
    {
      name: 'main',
      store: memoryStore(),
      device: { version: DEFAULT_VERSION, name: 'Test', browser: 'chrome', fullHistory: false },
      target: { url: server.url, rootKey: server.rootKey, timeoutMs: 5000 },
      queryTimeoutMs: 5000,
      reconnect: { attempts: 5, minDelayMs: 1, maxDelayMs: 10 },
      findVersion: () => Promise.reject(new Error('not expected')),
      ...overrides
    },
    {
      onConnection: state => {
        states.push(state)
        log.push(state.status)
        if (state.status === 'open') hooks.onOpen?.()
      },
      onQr: code => {
        log.push('qr')
        qr.resolve(code)
      },
      onPaired: () => log.push('paired'),
      onCaughtUp: () => log.push('caughtUp'),
      onDirty: type => {
        log.push(`dirty ${type}`)
        hooks.onDirty?.(type)
      },
      onIdentityChange: address => log.push(`identity ${address}`),
      onError: error => errors.push(error),
      ...handler
    }
  )
  // The phone writes to the clients that it links, and without the features nobody would answer.
  session.onStanza('message', { process: message => session.acknowledge(message) })
  context.after(() => session.stop())
  return { session, states, errors, qr: qr.promise, log, hooks }
}

/** Starts a session and links it to the phone. */
export async function pairSession(test: TestSession, phone: MockPhone): Promise<Session> {
  const opened = test.session.start()
  await phone.scan((await test.qr).text)
  await opened
  return test.session
}

export async function until(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 2000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${condition.toString()}`)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}
