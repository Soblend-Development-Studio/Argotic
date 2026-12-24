import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { ExternalBlobReference, SyncdPatch, decode, type proto } from '../proto/index.ts'
import { readError } from '../session/queries.ts'
import type { Ask } from '../session/usync.ts'
import type { StateCollection } from './mutations.ts'

const CONFLICT = 409

export interface StateRequest {
  name: StateCollection
  /** The last version that this device has. Undefined asks for a complete copy. */
  version: number | undefined
  /** An encoded patch that follows that version. */
  patch?: Uint8Array
}

/** What the server has of a collection after the version of this device. */
export interface StateAnswer {
  version: number
  snapshot: proto.ExternalBlobReference | undefined
  patches: proto.SyncdPatch[]
  /** There is more to ask for. */
  hasMore: boolean
  /** The patch was not accepted, because another device sent a different one before. */
  isConflict: boolean
}

export async function exchangeState(ask: Ask, request: StateRequest): Promise<StateAnswer> {
  const { name, version, patch } = request
  const attributes = {
    name,
    version: String(version ?? 0),
    return_snapshot: String(version === undefined)
  }
  const response = await ask({
    xmlns: 'w:sync:app:state',
    type: 'set',
    content: [
      node('sync', {}, [node('collection', attributes, patch && [node('patch', {}, patch)])])
    ]
  })
  return readAnswer(findChild(findChild(response, 'sync'), 'collection') ?? response)
}

function readAnswer(collection: BinaryNode): StateAnswer {
  const { type, version = '0', has_more_patches: more } = collection.attrs
  if (type === 'error') {
    const error = readError(collection)
    if (error.status !== CONFLICT) throw error
  }
  const snapshot = bytesOf(findChild(collection, 'snapshot'))
  return {
    version: Number(version),
    snapshot: snapshot && decode(ExternalBlobReference, snapshot),
    patches: childrenOf(findChild(collection, 'patches')).map(patch =>
      decode(SyncdPatch, bytesOf(patch)!)
    ),
    hasMore: more === 'true',
    isConflict: type === 'error'
  }
}
