import { channel, tracingChannel } from 'node:diagnostics_channel'
import type { Query } from '../session/queries.ts'
import type { DispatchDetails } from '../messages/dispatcher.ts'

/** Something that the client announced, before it reaches the listeners. */
export interface EventTrace {
  session: string
  name: string
  event: unknown
}

/** A stanza that was received, once it was processed. */
export interface StanzaTrace {
  session: string
  tag: string
  /** From its arrival until its events were emitted, including the wait for the store. */
  durationMs: number
}

/** A message, from the call that sends it until the server has it. */
export interface SendTrace extends DispatchDetails {
  session: string
}

export interface QueryTrace extends Pick<Query, 'type' | 'xmlns'> {
  session: string
}

// While nobody is subscribed, each of them only costs reading a property.
export const eventTraces = channel('argotic.event')
export const stanzaTraces = channel('argotic.stanza')
export const sendTraces = tracingChannel<unknown, SendTrace>('argotic.send')
export const queryTraces = tracingChannel<unknown, QueryTrace>('argotic.query')
