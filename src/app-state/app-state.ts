import { setTimeout as sleep } from 'node:timers/promises'
import { filterChildren, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { ArgoticError } from '../errors.ts'
import type { Media } from '../media/media.ts'
import type { Link } from '../messages/link.ts'
import type { Outbox } from '../messages/outbox.ts'
import { ProtocolType } from '../messages/traits.ts'
import type { proto } from '../proto/index.ts'
import type { StanzaHandler } from '../session/session.ts'
import { StateKeys, StateKeysMissing, nameOf, saveStateKeys } from './keys.ts'
import { STATE_COLLECTIONS, type StateChange, type StateCollection } from './mutations.ts'
import { SharedCollection, type StateContext } from './shared-collection.ts'

const MAX_KEY_REQUESTS = 64
const KEY_REQUEST_INTERVAL_MS = 24 * 3600 * 1000
const FIRST_KEYS_WAIT_MS = 20_000

export interface AppStateParts extends Pick<StateContext, 'announce' | 'onError'> {
  media: Media
  outbox: Outbox
}

/**
 * The settings that the devices of an account share: contacts, muted chats, starred messages…
 * Everything passes through the server encrypted with keys that only the devices have.
 */
export class AppState implements StanzaHandler {
  private readonly link: Link
  private readonly parts: AppStateParts
  private readonly collections: ReadonlyMap<string, SharedCollection>
  /** When each key was requested. The phone only answers when somebody opens WhatsApp on it. */
  private readonly requests = new BoundedMap<number>(MAX_KEY_REQUESTS)
  private keysArrival = Promise.withResolvers<void>()

  constructor(link: Link, parts: AppStateParts) {
    this.link = link
    this.parts = parts
    const { media, announce, onError } = parts
    const context = { link, media, announce, onError }
    this.collections = new Map(
      STATE_COLLECTIONS.map(name => [name, new SharedCollection(name, context)])
    )
    link.storage.track({
      clear: () => {
        for (const collection of this.collections.values()) collection.clear()
      }
    })
  }

  /** Continues, on each connection, what was left unfinished by the previous one. */
  async resume(): Promise<void> {
    const known = await this.link.storage.list('app-state')
    await this.refresh(
      STATE_COLLECTIONS.filter(name => !known.has(name) || this.collections.get(name)!.isOutdated)
    )
  }

  /** Receives what changed. What fails is reported, and requested again on the next connection. */
  async refresh(names: readonly string[] = STATE_COLLECTIONS): Promise<void> {
    const collections = names.map(name => this.collections.get(name)).filter(found => !!found)
    await Promise.all(
      collections.map(collection =>
        collection.catchUp().catch((error: unknown) => this.recover(error))
      )
    )
  }

  /** Receives the notifications of the type `server_sync`: another device changed something. */
  async process(notice: BinaryNode): Promise<void> {
    const changed = filterChildren(notice, 'collection').filter(({ attrs }) => {
      const known = this.collections.get(attrs.name ?? '')?.version
      return known === undefined || known < Number(attrs.version)
    })
    await this.refresh(changed.map(({ attrs }) => attrs.name ?? ''))
  }

  /** The phone shares its keys after linking a device, when it changes them and when it is asked. */
  async acceptKeys(share: proto.Message.AppStateSyncKeyShare): Promise<void> {
    await saveStateKeys(this.link.storage, share)
    this.keysArrival.resolve()
    this.keysArrival = Promise.withResolvers()
    await this.refresh()
  }

  /** Changes settings in every device of the account. */
  async change(collection: StateCollection, changes: readonly StateChange[]): Promise<void> {
    await this.waitForFirstKeys()
    try {
      await this.collections.get(collection)!.change(changes)
    } catch (error) {
      if (error instanceof StateKeysMissing) this.requestKeys(error.ids)
      throw error
    }
  }

  /** The first ones take a moment after linking this device, when it can already be used. */
  private async waitForFirstKeys(): Promise<void> {
    const { promise } = this.keysArrival
    const { newest } = await StateKeys.load(this.link.storage)
    if (!newest) await Promise.race([promise, sleep(FIRST_KEYS_WAIT_MS, undefined, { ref: false })])
  }

  private recover(error: unknown): void {
    if (error instanceof StateKeysMissing) this.requestKeys(error.ids)
    else if (!(error instanceof ArgoticError) || error.code !== 'CONNECTION_CLOSED') {
      this.parts.onError(error)
    }
  }

  private requestKeys(ids: readonly Buffer[]): void {
    const now = Date.now()
    const wanted = ids.filter(
      id => now - (this.requests.get(nameOf(id)) ?? 0) > KEY_REQUEST_INTERVAL_MS
    )
    if (wanted.length === 0) return
    for (const id of wanted) this.requests.set(nameOf(id), now)
    const request = {
      type: ProtocolType.AppStateKeyRequest,
      appStateSyncKeyRequest: { keyIds: wanted.map(keyId => ({ keyId })) }
    }
    this.parts.outbox.sendToPhone({ protocolMessage: request }).catch((error: unknown) => {
      for (const id of wanted) this.requests.delete(nameOf(id))
      this.recover(error)
    })
  }
}
