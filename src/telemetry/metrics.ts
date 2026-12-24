import type { TracingChannelSubscribers } from 'node:diagnostics_channel'
import { createHistogram, type RecordableHistogram } from 'node:perf_hooks'
import type { ConnectionState } from '../session/session.ts'
import {
  eventTraces,
  queryTraces,
  sendTraces,
  stanzaTraces,
  type EventTrace,
  type SendTrace,
  type StanzaTrace
} from './traces.ts'

const LONGEST_US = 60_000_000

/** In milliseconds. */
export interface LatencySummary {
  count: number
  mean: number
  p50: number
  p95: number
  p99: number
  max: number
}

export interface SessionMetrics {
  status: ConnectionState['status']
  /** Times that the connection was lost. */
  reconnections: number
  /** Messages of others, and of the other devices of the account. */
  received: number
  undecryptable: number
  sent: number
  failed: number
  /** Messages that wait for their turn or for the answer of the server. */
  sending: number
  errors: number
}

export interface MetricsSnapshot {
  sessions: Record<string, SessionMetrics>
  /** From the arrival of a message until its events have been emitted. */
  processing: LatencySummary
  /** From the call that sends a message until the server has it, with the wait for its turn. */
  sending: LatencySummary
  /** What the server takes to answer. */
  queries: LatencySummary
}

/** Counts and measures what every client of the process does, from its creation until `stop`. */
export class Metrics {
  private readonly sessions = new Map<string, SessionMetrics>()
  private readonly processing = new Latency()
  private readonly sending = new Latency()
  private readonly queries = new Latency()
  private readonly sends = this.follow<SendTrace>(this.sending, {
    onStart: ({ session }) => void this.of(session).sending++,
    onEnd: ({ session }, hasFailed) => {
      const metrics = this.of(session)
      metrics.sending--
      if (hasFailed) metrics.failed++
      else metrics.sent++
    }
  })
  private readonly asks = this.follow(this.queries)

  constructor() {
    eventTraces.subscribe(this.onEvent)
    stanzaTraces.subscribe(this.onStanza)
    sendTraces.subscribe(this.sends)
    queryTraces.subscribe(this.asks)
  }

  stop(): void {
    eventTraces.unsubscribe(this.onEvent)
    stanzaTraces.unsubscribe(this.onStanza)
    sendTraces.unsubscribe(this.sends)
    queryTraces.unsubscribe(this.asks)
  }

  snapshot(): MetricsSnapshot {
    return {
      sessions: Object.fromEntries([...this.sessions].map(([name, data]) => [name, { ...data }])),
      processing: this.processing.summary(),
      sending: this.sending.summary(),
      queries: this.queries.summary()
    }
  }

  /** The same in the text format of Prometheus. */
  toPrometheus(): string {
    const lines: string[] = []
    const count = (
      name: string,
      type: 'counter' | 'gauge',
      read: (of: SessionMetrics) => number
    ) => {
      lines.push(`# TYPE argotic_${name} ${type}`)
      for (const [session, metrics] of this.sessions) {
        lines.push(`argotic_${name}{session=${JSON.stringify(session)}} ${read(metrics)}`)
      }
    }
    count('connected', 'gauge', ({ status }) => Number(status === 'open'))
    count('reconnections_total', 'counter', ({ reconnections }) => reconnections)
    count('messages_received_total', 'counter', ({ received }) => received)
    count('messages_undecryptable_total', 'counter', ({ undecryptable }) => undecryptable)
    count('messages_sent_total', 'counter', ({ sent }) => sent)
    count('messages_failed_total', 'counter', ({ failed }) => failed)
    count('messages_sending', 'gauge', ({ sending }) => sending)
    count('errors_total', 'counter', ({ errors }) => errors)
    for (const name of ['processing', 'sending', 'queries'] as const) {
      lines.push(...this[name].toPrometheus(`argotic_${name}_seconds`))
    }
    return `${lines.join('\n')}\n`
  }

  private readonly onEvent = (message: unknown): void => {
    const { session, name, event } = message as EventTrace
    const metrics = this.of(session)
    if (name === 'message') metrics.received++
    else if (name === 'undecryptable') metrics.undecryptable++
    else if (name === 'error') metrics.errors++
    else if (name === 'connection') {
      const { status } = event as ConnectionState
      if (status === 'reconnecting' && metrics.status === 'open') metrics.reconnections++
      metrics.status = status
    }
  }

  private readonly onStanza = (message: unknown): void => {
    const { tag, durationMs } = message as StanzaTrace
    if (tag === 'message') this.processing.record(durationMs)
  }

  private follow<Trace extends object>(
    latency: Latency,
    hooks: { onStart?(trace: Trace): void; onEnd?(trace: Trace, hasFailed: boolean): void } = {}
  ): TracingChannelSubscribers<Trace> {
    const starts = new WeakMap<Trace, number>()
    const ignore = () => undefined
    return {
      start: trace => {
        starts.set(trace, performance.now())
        hooks.onStart?.(trace)
      },
      end: ignore,
      asyncStart: ignore,
      asyncEnd: trace => {
        const startedAt = starts.get(trace)
        // It started before anybody was measuring.
        if (startedAt === undefined) return
        latency.record(performance.now() - startedAt)
        hooks.onEnd?.(trace, 'error' in trace)
      },
      error: ignore
    }
  }

  private of(session: string): SessionMetrics {
    let metrics = this.sessions.get(session)
    if (!metrics) {
      metrics = {
        status: 'closed',
        reconnections: 0,
        received: 0,
        undecryptable: 0,
        sent: 0,
        failed: 0,
        sending: 0,
        errors: 0
      }
      this.sessions.set(session, metrics)
    }
    return metrics
  }
}

/** Keeps how many times each duration happened, with an error below 1 %. */
class Latency {
  private readonly histogram: RecordableHistogram = createHistogram({
    lowest: 1,
    highest: LONGEST_US,
    figures: 2
  })

  record(milliseconds: number): void {
    const microseconds = Math.round(milliseconds * 1000)
    this.histogram.record(Math.min(LONGEST_US, Math.max(1, microseconds)))
  }

  summary(): LatencySummary {
    const { count, mean, max } = this.histogram
    if (count === 0) return { count, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 }
    const at = (percentile: number) => this.histogram.percentile(percentile) / 1000
    return { count, mean: mean / 1000, p50: at(50), p95: at(95), p99: at(99), max: max / 1000 }
  }

  toPrometheus(name: string): string[] {
    const { count, mean, p50, p95, p99 } = this.summary()
    return [
      `# TYPE ${name} summary`,
      `${name}{quantile="0.5"} ${p50 / 1000}`,
      `${name}{quantile="0.95"} ${p95 / 1000}`,
      `${name}{quantile="0.99"} ${p99 / 1000}`,
      `${name}_sum ${(mean * count) / 1000}`,
      `${name}_count ${count}`
    ]
  }
}
