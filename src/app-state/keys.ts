import { asBuffer } from '../bytes.ts'
import { hkdfSha256 } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import type { proto } from '../proto/index.ts'
import type { SessionStore } from '../store/session-store.ts'

const COLLECTION = 'app-state-key'
const INFO = 'WhatsApp Mutation Keys'
const PART_SIZE = 32
const PARTS = 5
const DEVICE_SIZE = 2

/** What is derived from one of the keys that the phone shares. */
export interface StateKey {
  id: Buffer
  index: Buffer
  encryption: Buffer
  valueMac: Buffer
  snapshotMac: Buffer
  patchMac: Buffer
}

/** Some settings are encrypted with keys that this device does not have. */
export class StateKeysMissing extends ArgoticError {
  readonly ids: readonly Buffer[]

  constructor(ids: readonly Buffer[]) {
    super('APP_STATE_FAILED', 'The phone has not shared the keys of its settings with this device')
    this.ids = ids
  }
}

/** The keys with which the devices of an account read and write its settings. */
export class StateKeys {
  private readonly keys: ReadonlyMap<string, StateKey>

  private constructor(keys: ReadonlyMap<string, StateKey>) {
    this.keys = keys
  }

  static async load(storage: SessionStore): Promise<StateKeys> {
    const keys = new Map<string, StateKey>()
    for (const [name, secret] of await storage.list(COLLECTION)) {
      keys.set(name, deriveKey(Buffer.from(name, 'hex'), secret))
    }
    return new StateKeys(keys)
  }

  /** The key for new changes. Undefined if the phone has not shared any yet. */
  get newest(): StateKey | undefined {
    let newest: StateKey | undefined
    for (const key of this.keys.values()) {
      if (!newest || isNewer(key.id, newest.id)) newest = key
    }
    return newest
  }

  get(id: Uint8Array): StateKey | undefined {
    return this.keys.get(nameOf(id))
  }

  /** Throws if any of them is not here. */
  require(ids: Iterable<Uint8Array>): void {
    const missing = new Map<string, Buffer>()
    for (const id of ids) {
      const name = nameOf(id)
      if (!this.keys.has(name)) missing.set(name, asBuffer(id))
    }
    if (missing.size > 0) throw new StateKeysMissing([...missing.values()])
  }
}

export async function saveStateKeys(
  storage: SessionStore,
  { keys = [] }: proto.Message.AppStateSyncKeyShare
): Promise<void> {
  const known = await storage.list(COLLECTION)
  for (const { keyId, keyData } of keys) {
    if (!keyId?.keyId || !keyData?.keyData) continue
    const name = nameOf(keyId.keyId)
    // A key never changes, so another one with its name would make what it encrypted unreadable.
    if (!known.has(name)) storage.journal.put(COLLECTION, name, Buffer.from(keyData.keyData))
  }
  await storage.journal.settled()
}

export function nameOf(keyId: Uint8Array): string {
  return asBuffer(keyId).toString('hex')
}

/** The id of a key is the number of the device that made it, and an epoch that always grows. */
function isNewer(left: Buffer, right: Buffer): boolean {
  const byEpoch = Buffer.compare(left.subarray(DEVICE_SIZE), right.subarray(DEVICE_SIZE))
  return byEpoch === 0 ? Buffer.compare(left, right) < 0 : byEpoch > 0
}

function deriveKey(id: Buffer, secret: Uint8Array): StateKey {
  const expanded = hkdfSha256(secret, PARTS * PART_SIZE, INFO)
  const part = (number: number) => expanded.subarray(number * PART_SIZE, (number + 1) * PART_SIZE)
  return {
    id,
    index: part(0),
    encryption: part(1),
    valueMac: part(2),
    snapshotMac: part(3),
    patchMac: part(4)
  }
}
