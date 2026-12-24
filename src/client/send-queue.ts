import { ArgoticError, QueryError } from '../errors.ts'
import type { DispatchDetails, Dispatcher, Priority } from '../messages/dispatcher.ts'
import type { ConnectionState } from '../session/session.ts'
import { sendTraces } from '../telemetry/traces.ts'
import { TokenBucket } from './token-bucket.ts'

const FIRST_RETRY_MS = 1000
const TOO_MANY_REQUESTS = 429
const INTERNAL_ERROR = 500
const MAX_DRAIN_MS = 5000

export interface QueueOptions {
  /**
   * Messages that can leave in some time. They can leave together, and from there on they are spread
   * over that time. Without this, there is no limit.
   */
  rate?: { messages: number; seconds: number }
  /** Messages that can be waiting for the answer of the server at once. */
  concurrency: number
  /** Messages that can be waiting for their turn. Beyond that, sending fails with `QUEUE_FULL`. */
  capacity: number
  /** Times that a message is sent again if the connection or the server fail. */
  retries: number
}

export interface QueueHost {
  readonly name: string
  /** Whether messages can be sent. */
  readonly isOpen: boolean
}

interface Job {
  /** Order of arrival, which is not lost when it has to be sent again. */
  position: number
  priority: Priority
  failures: number
  send(): Promise<void>
  reject(error: unknown): void
}

/** Messages that wait for the connection, for their turn or for the server to recover. */
export class SendQueue implements Dispatcher {
  private readonly host: QueueHost
  private readonly options: QueueOptions
  private readonly bucket: TokenBucket | undefined
  private readonly lines: Record<Priority, Job[]> = { high: [], normal: [], low: [] }
  /** Jobs that wait some time before they return to their line. */
  private readonly resting = new Map<Job, NodeJS.Timeout>()
  private readonly doors: PromiseWithResolvers<void>[] = []
  private alarm: NodeJS.Timeout | undefined
  private onIdle: (() => void) | undefined
  private count = 0
  private active = 0
  private closed: ArgoticError | undefined = notStarted()

  constructor(host: QueueHost, options: QueueOptions) {
    const { rate } = options
    this.host = host
    this.options = options
    this.bucket = rate && new TokenBucket(rate.messages, rate.seconds * 1000)
  }

  /** Has to know every change of the connection. */
  follow(state: ConnectionState): void {
    if (state.status === 'closed') {
      this.close(state.reason ?? stopped())
      return
    }
    this.closed = undefined
    if (state.status !== 'open') return
    for (const door of this.doors.splice(0)) door.resolve()
    this.advance()
  }

  /** Rejects what is waiting, and gives what has already left some time to get its answer. */
  async drain(): Promise<void> {
    this.close(stopped())
    if (this.active === 0) return
    const { promise, resolve } = Promise.withResolvers<void>()
    this.onIdle = resolve
    const timer = setTimeout(resolve, MAX_DRAIN_MS)
    await promise
    clearTimeout(timer)
  }

  ready(): Promise<void> | undefined {
    if (this.closed) return Promise.reject(this.closed)
    if (this.host.isOpen) return undefined
    if (this.doors.length >= this.options.capacity) return Promise.reject(this.full())
    const door = Promise.withResolvers<void>()
    this.doors.push(door)
    return door.promise
  }

  dispatch<T>(send: () => Promise<T>, details: DispatchDetails): Promise<T> {
    if (!sendTraces.hasSubscribers) return this.enqueue(send, details.priority)
    const trace = { ...details, session: this.host.name }
    return sendTraces.tracePromise(() => this.enqueue(send, details.priority), trace)
  }

  private enqueue<T>(send: () => Promise<T>, priority: Priority): Promise<T> {
    if (this.closed) return Promise.reject(this.closed)
    const line = this.lines[priority]
    if (line.length >= this.options.capacity) return Promise.reject(this.full())
    return new Promise<T>((resolve, reject) => {
      const position = this.count++
      line.push({ position, priority, failures: 0, send: () => send().then(resolve), reject })
      this.advance()
    })
  }

  private advance(): void {
    const { high, normal, low } = this.lines
    while (this.host.isOpen && this.active < this.options.concurrency) {
      const line = [high, normal, low].find(({ length }) => length > 0)
      if (!line) return
      const waitMs = this.bucket?.take() ?? 0
      if (waitMs > 0) {
        this.alarm ??= setTimeout(() => {
          this.alarm = undefined
          this.advance()
        }, waitMs)
        return
      }
      this.start(line.shift()!)
    }
  }

  private start(job: Job): void {
    this.active++
    job
      .send()
      .catch((error: unknown) => this.recover(job, error))
      .finally(() => {
        this.active--
        this.advance()
        if (this.active === 0) this.onIdle?.()
      })
  }

  private recover(job: Job, error: unknown): void {
    const waitMs = retryDelay(error, job.failures)
    if (waitMs === undefined || job.failures >= this.options.retries || this.closed) {
      job.reject(error)
      return
    }
    job.failures++
    if (waitMs === 0) {
      this.restore(job)
      return
    }
    const timer = setTimeout(() => {
      this.resting.delete(job)
      this.restore(job)
      this.advance()
    }, waitMs)
    this.resting.set(job, timer)
  }

  /** Puts a job where it was, before those that arrived later. */
  private restore(job: Job): void {
    const line = this.lines[job.priority]
    const next = line.findIndex(({ position }) => position > job.position)
    line.splice(next === -1 ? line.length : next, 0, job)
  }

  private close(reason: ArgoticError): void {
    this.closed = reason
    clearTimeout(this.alarm)
    this.alarm = undefined
    for (const timer of this.resting.values()) clearTimeout(timer)
    const jobs = [
      ...Object.values(this.lines).flatMap(line => line.splice(0)),
      ...this.resting.keys()
    ]
    this.resting.clear()
    for (const waiter of [...jobs, ...this.doors.splice(0)]) waiter.reject(reason)
  }

  private full(): ArgoticError {
    const text = `${this.options.capacity} messages are already waiting to be sent`
    return new ArgoticError('QUEUE_FULL', text)
  }
}

function stopped(): ArgoticError {
  return new ArgoticError('CONNECTION_CLOSED', 'The client was closed')
}

function notStarted(): ArgoticError {
  return new ArgoticError('CONNECTION_CLOSED', 'The client is not connected: call connect() first')
}

/** How long to wait to send the same message again. Undefined if that would not help. */
function retryDelay(error: unknown, failures: number): number | undefined {
  if (!(error instanceof ArgoticError)) return undefined
  switch (error.code) {
    case 'CONNECTION_CLOSED':
    case 'QUERY_TIMEOUT':
      return 0
    case 'QUERY_FAILED':
    case 'SEND_FAILED': {
      const answer = error instanceof QueryError ? error : error.cause
      if (!(answer instanceof QueryError)) return undefined
      const isBusy = answer.status === TOO_MANY_REQUESTS || answer.status >= INTERNAL_ERROR
      return isBusy ? (answer.retryAfterMs ?? FIRST_RETRY_MS * 2 ** failures) : undefined
    }
    default:
      return undefined
  }
}
