import { asBuffer, uint64 } from '../bytes.ts'
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  equalBytes,
  hmacSha256,
  hmacSha512,
  randomBytes
} from '../crypto/primitives.ts'
import { SyncActionData, decode, encode, type proto } from '../proto/index.ts'
import type { StateKey } from './keys.ts'
import type { LtHash } from './lthash.ts'

/** Groups of settings that are synchronised separately. */
export const STATE_COLLECTIONS = [
  'critical_block',
  'critical_unblock_low',
  'regular_high',
  'regular_low',
  'regular'
] as const

export type StateCollection = (typeof STATE_COLLECTIONS)[number]

const Operation = { Set: 0, Remove: 1 } as const
const IV_SIZE = 16
const MAC_SIZE = 32
const EMPTY = Buffer.alloc(0)

/** A setting of the account, of a chat or of a message. */
export interface StateChange {
  /** What it is about, for example `['mute', chat]`. */
  index: readonly string[]
  /** Undefined when the setting is deleted. */
  value: proto.SyncActionValue | undefined
  /** Version of the format of the value. */
  version: number
}

/** What identifies the value of a setting without having to read it. */
export interface StateEntry {
  indexMac: Buffer
  valueMac: Buffer
  isRemoval: boolean
}

export function entryOf({ operation, record }: proto.SyncdMutation): StateEntry {
  return {
    indexMac: asBuffer(record?.index?.blob ?? EMPTY),
    valueMac: asBuffer(record?.value?.blob ?? EMPTY).subarray(-MAC_SIZE),
    isRemoval: operation === Operation.Remove
  }
}

export function keyIdOf({ record }: proto.SyncdMutation): Uint8Array {
  return record?.keyId?.id ?? EMPTY
}

/** Undefined if it was not made with this key, or if somebody altered it. */
export function openMutation(
  mutation: proto.SyncdMutation,
  key: StateKey
): StateChange | undefined {
  const { operation = Operation.Set, record } = mutation
  const { indexMac, valueMac, isRemoval } = entryOf(mutation)
  const sealed = asBuffer(record?.value?.blob ?? EMPTY).subarray(0, -MAC_SIZE)
  if (!equalBytes(macOfValue(key, operation, sealed), valueMac)) return undefined
  const [iv, ciphertext] = [sealed.subarray(0, IV_SIZE), sealed.subarray(IV_SIZE)]
  const plaintext = aesCbcDecrypt(key.encryption, iv, ciphertext)
  if (!plaintext) return undefined
  const { index = EMPTY, value, version = 0 } = decode(SyncActionData, plaintext)
  if (!equalBytes(hmacSha256(key.index, index), indexMac)) return undefined
  const parsed = JSON.parse(asBuffer(index).toString()) as string[]
  return { index: parsed, value: isRemoval ? undefined : value, version }
}

/** `now` tells which change wins when two devices make them at the same time. */
export function sealMutation(change: StateChange, key: StateKey, now: number): proto.SyncdMutation {
  const operation = change.value ? Operation.Set : Operation.Remove
  const index = Buffer.from(JSON.stringify(change.index))
  const plaintext = encode(SyncActionData, {
    index,
    value: { ...change.value, timestamp: now },
    padding: EMPTY,
    version: change.version
  })
  const iv = randomBytes(IV_SIZE)
  const sealed = Buffer.concat([iv, aesCbcEncrypt(key.encryption, iv, plaintext)])
  return {
    operation,
    record: {
      index: { blob: hmacSha256(key.index, index) },
      value: { blob: Buffer.concat([sealed, macOfValue(key, operation, sealed)]) },
      keyId: { id: key.id }
    }
  }
}

/** Proves what a collection contains in one of its versions. */
export function macOfState(
  key: StateKey,
  collection: StateCollection,
  version: number,
  { bytes }: LtHash
): Buffer {
  return hmacSha256(
    key.snapshotMac,
    Buffer.concat([bytes, uint64(version), Buffer.from(collection)])
  )
}

/** Proves what a patch changes, and in which order. */
export function macOfPatch(
  key: StateKey,
  collection: StateCollection,
  version: number,
  { snapshotMac = EMPTY, mutations = [] }: proto.SyncdPatch
): Buffer {
  const values = mutations.map(mutation => entryOf(mutation).valueMac)
  return hmacSha256(
    key.patchMac,
    Buffer.concat([snapshotMac, ...values, uint64(version), Buffer.from(collection)])
  )
}

function macOfValue({ id, valueMac }: StateKey, operation: number, sealed: Uint8Array): Buffer {
  const associated = Buffer.concat([Buffer.from([operation + 1]), id])
  return hmacSha512(
    valueMac,
    Buffer.concat([associated, sealed, uint64(associated.length)])
  ).subarray(0, MAC_SIZE)
}
