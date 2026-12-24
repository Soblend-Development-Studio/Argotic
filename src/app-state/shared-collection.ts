import { setTimeout as sleep } from 'node:timers/promises'
import { deviceOf } from '../binary/jid.ts'
import { equalBytes } from '../crypto/primitives.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import { Limiter } from '../limiter.ts'
import { remoteFile } from '../media/file.ts'
import type { Media } from '../media/media.ts'
import type { Link } from '../messages/link.ts'
import { Pace } from '../pace.ts'
import {
  SyncdMutations,
  SyncdPatch,
  SyncdSnapshot,
  decodeParts,
  encode,
  type proto
} from '../proto/index.ts'
import { exchangeState, type StateAnswer, type StateRequest } from './exchange.ts'
import { StateKeys, type StateKey } from './keys.ts'
import { LocalCollection } from './local-collection.ts'
import {
  entryOf,
  keyIdOf,
  macOfPatch,
  macOfState,
  openMutation,
  sealMutation,
  type StateChange,
  type StateCollection
} from './mutations.ts'

const MAX_ATTEMPTS = 5
const FIRST_WAIT_MS = 2000
const TOO_MANY_REQUESTS = 429
const FIRST_SERVER_ERROR = 500
const EMPTY = Buffer.alloc(0)

/** What every collection of an account needs. */
export interface StateContext {
  link: Link
  media: Media
  /** Tells what other devices changed. It happens again if the process ends before it resolves. */
  announce(changes: readonly StateChange[], isInitial: boolean): Promise<void>
  onError(cause: unknown): void
}

/** What this device has does not follow from what the server says. */
class StateMismatch extends ArgoticError {
  constructor(name: StateCollection, problem: string) {
    super('APP_STATE_FAILED', `The settings in "${name}" ${problem}`)
  }
}

/** Settings that the server keeps for every device of the account, without being able to read them. */
export class SharedCollection {
  /** Last version that this process knows to have. */
  version: number | undefined
  /** There are changes that could not be received yet. */
  isOutdated = false
  private readonly name: StateCollection
  private readonly context: StateContext
  /** Only one thing at a time changes what is stored. */
  private readonly turns = new Limiter(1)

  constructor(name: StateCollection, context: StateContext) {
    this.name = name
    this.context = context
  }

  clear(): void {
    this.version = undefined
    this.isOutdated = false
  }

  /** Receives what other devices changed. The calls that arrive while one waits count as one. */
  catchUp(): Promise<void> {
    this.isOutdated = true
    return this.turns.run(async () => {
      if (this.isOutdated) await this.receive(await StateKeys.load(this.context.link.storage))
    })
  }

  /** Changes settings in every device of the account. */
  change(changes: readonly StateChange[]): Promise<void> {
    return this.turns.run(async () => {
      const { storage } = this.context.link
      const keys = await StateKeys.load(storage)
      const key = keys.newest
      if (!key) throw this.failure('cannot be changed until the phone shares its keys')
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const local = await LocalCollection.load(storage, this.name)
        if (local.version !== undefined && !this.isOutdated) {
          if (await this.send(local, changes, key)) return
          this.isOutdated = true
        }
        await this.receive(keys)
      }
      throw this.failure('are being changed by other devices')
    })
  }

  /** Returns false if another device changed something before. */
  private async send(
    local: LocalCollection,
    changes: readonly StateChange[],
    key: StateKey
  ): Promise<boolean> {
    const { name } = this
    const { account, now } = this.context.link
    const { version: base = 0 } = local
    const version = base + 1
    const mutations = changes.map(change => sealMutation(change, key, now))
    await this.apply(local, mutations, new Pace())
    const patch: proto.SyncdPatch = {
      mutations,
      snapshotMac: macOfState(key, name, version, local.hash),
      keyId: { id: key.id },
      deviceIndex: deviceOf(account.jid)
    }
    patch.patchMac = macOfPatch(key, name, version, patch)
    const { isConflict } = await this.ask({ name, version: base, patch: encode(SyncdPatch, patch) })
    if (isConflict) return false
    await local.save(version)
    this.version = version
    return true
  }

  private async receive(keys: StateKeys): Promise<void> {
    // The phone shares them after linking this device, and then everything is requested.
    if (!keys.newest) return
    this.isOutdated = false
    try {
      await this.download(keys)
    } catch (error) {
      this.isOutdated = true
      throw error
    }
  }

  private async download(keys: StateKeys): Promise<void> {
    const { name } = this
    const local = await LocalCollection.load(this.context.link.storage, name)
    let isInitial = local.version === undefined
    for (;;) {
      const { version: before } = local
      const answer = await this.ask({ name, version: before })
      try {
        await this.follow(local, answer, keys, isInitial)
      } catch (error) {
        if (!(error instanceof StateMismatch) || isInitial) throw error
        local.clear()
        isInitial = true
        continue
      }
      this.version = local.version
      if (!answer.hasMore) return
      if (local.version === before) throw this.failure('do not arrive, although there are more')
    }
  }

  private async follow(
    local: LocalCollection,
    { version, snapshot, patches }: StateAnswer,
    keys: StateKeys,
    isInitial: boolean
  ): Promise<void> {
    if (snapshot) await this.receiveSnapshot(local, snapshot, keys)
    for (const patch of patches) await this.receivePatch(local, patch, keys, isInitial)
    // Nobody has used this collection yet, and knowing it saves asking again.
    if (local.version === undefined) await local.save(version)
  }

  private async receiveSnapshot(
    local: LocalCollection,
    reference: proto.ExternalBlobReference,
    keys: StateKeys
  ): Promise<void> {
    const pace = new Pace()
    const mutations: proto.SyncdMutation[] = []
    const summary: proto.SyncdSnapshot = {}
    await pace.each(decodeParts(SyncdSnapshot, await this.readFile(reference)), part => {
      if (part.records) mutations.push(...part.records.map(record => ({ record })))
      else Object.assign(summary, part)
    })
    const version = Number(summary.version?.version ?? 0)
    const keyId = summary.keyId?.id ?? EMPTY
    keys.require([keyId, ...mutations.map(keyIdOf)])
    local.clear()
    await this.apply(local, mutations, pace)
    const mac = macOfState(keys.get(keyId)!, this.name, version, local.hash)
    // Each value proves by itself where it comes from, so the ones that are here are still good.
    if (!equalBytes(mac, summary.mac ?? EMPTY)) {
      this.context.onError(this.failure('arrived incomplete'))
    }
    await this.announce(mutations, keys, true, pace)
    await local.save(version)
  }

  private async receivePatch(
    local: LocalCollection,
    patch: proto.SyncdPatch,
    keys: StateKeys,
    isInitial: boolean
  ): Promise<void> {
    const { name } = this
    const next = (local.version ?? 0) + 1
    const version = Number(patch.version?.version ?? next)
    if (version < next) return
    if (version > next) throw new StateMismatch(name, 'are missing a change')
    if (patch.exitCode?.code) throw this.failure(`are closed with code ${patch.exitCode.code}`)
    const pace = new Pace()
    const mutations = await this.mutationsOf(patch, pace)
    const keyId = patch.keyId?.id ?? EMPTY
    keys.require([keyId, ...mutations.map(keyIdOf)])
    const mac = macOfPatch(keys.get(keyId)!, name, version, { ...patch, mutations })
    if (!equalBytes(mac, patch.patchMac ?? EMPTY)) {
      throw new StateMismatch(name, 'arrived with a change that is not authentic')
    }
    // The patch also proves what the collection contains after it. A difference there comes from
    // before, and WhatsApp Web ignores it too.
    await this.apply(local, mutations, pace)
    await this.announce(mutations, keys, isInitial, pace)
    await local.save(version)
  }

  /** Big patches carry their contents in a file. */
  private async mutationsOf(patch: proto.SyncdPatch, pace: Pace): Promise<proto.SyncdMutation[]> {
    const { externalMutations, mutations = [] } = patch
    if (!externalMutations) return mutations
    const bytes = await this.readFile(externalMutations)
    await pace.each(decodeParts(SyncdMutations, bytes), part => {
      mutations.push(...(part.mutations ?? []))
    })
    return mutations
  }

  private async apply(
    local: LocalCollection,
    mutations: readonly proto.SyncdMutation[],
    pace: Pace
  ): Promise<void> {
    const entries = mutations.map(entryOf)
    await local.prepare(entries)
    await pace.each(entries, entry => local.apply(entry))
  }

  private async announce(
    mutations: readonly proto.SyncdMutation[],
    keys: StateKeys,
    isInitial: boolean,
    pace: Pace
  ): Promise<void> {
    const changes: StateChange[] = []
    await pace.each(mutations, mutation => {
      const change = openMutation(mutation, keys.get(keyIdOf(mutation))!)
      if (change) changes.push(change)
    })
    const unreadable = mutations.length - changes.length
    if (unreadable > 0) {
      this.context.onError(this.failure(`include ${unreadable} that cannot be read`))
    }
    await this.context.announce(changes, isInitial)
  }

  private readFile(reference: proto.ExternalBlobReference): Promise<Buffer> {
    const { fileSizeBytes: fileLength } = reference
    return this.context.media.download(remoteFile('app-state', { ...reference, fileLength }))
  }

  /** Waits and asks again when the server is busy. */
  private async ask(request: StateRequest): Promise<StateAnswer> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await exchangeState(this.context.link.ask, request)
      } catch (error) {
        if (!isTemporary(error) || attempt === MAX_ATTEMPTS) throw error
        const waitMs = error.retryAfterMs ?? FIRST_WAIT_MS * 2 ** (attempt - 1)
        await sleep(waitMs, undefined, { ref: false })
      }
    }
  }

  private failure(problem: string): ArgoticError {
    return new ArgoticError('APP_STATE_FAILED', `The settings in "${this.name}" ${problem}`)
  }
}

function isTemporary(error: unknown): error is QueryError {
  return (
    error instanceof QueryError &&
    (error.status === TOO_MANY_REQUESTS || error.status >= FIRST_SERVER_ERROR)
  )
}
