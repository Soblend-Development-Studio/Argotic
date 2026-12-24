import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import { asBuffer } from '../bytes.ts'
import {
  ExternalBlobReference,
  SyncdPatch,
  SyncdSnapshot,
  decode,
  encode,
  type proto
} from '../proto/index.ts'
import type { Endpoint } from './device.ts'
import type { MockPhone } from './phone.ts'
import type { Service } from './services.ts'
import type { MockStorage } from './storage.ts'

/** So that catching up with a long history takes several requests, as it does in WhatsApp. */
const PATCHES_PER_ANSWER = 20
const REMOVE = 1

/** Tells the other devices of an account that a collection has changed. */
export type NotifyState = (phone: MockPhone, author: Endpoint, collection: BinaryNode) => void

/** One of the collections of an account, as the server keeps it: without being able to read it. */
class VaultCollection {
  readonly patches: proto.SyncdPatch[] = []
  private readonly records = new Map<string, proto.SyncdRecord>()

  get version(): number {
    return this.patches.length
  }

  add(patch: proto.SyncdPatch): void {
    this.patches.push({ ...patch, version: { version: this.version + 1 } })
    for (const { operation, record = {} } of patch.mutations ?? []) {
      const name = asBuffer(record.index!.blob!).toString('hex')
      if (operation === REMOVE) this.records.delete(name)
      else this.records.set(name, record)
    }
  }

  snapshot(): proto.SyncdSnapshot {
    const { version, snapshotMac: mac, keyId } = this.patches.at(-1)!
    return { version, records: [...this.records.values()], mac, keyId }
  }
}

/** The settings that the devices of each account share. */
export function stateService(storage: MockStorage, notify: NotifyState): Service {
  const vaults = new Map<MockPhone, Map<string, VaultCollection>>()
  const find = (phone: MockPhone, name: string): VaultCollection => {
    const vault = vaults.get(phone) ?? new Map<string, VaultCollection>()
    vaults.set(phone, vault)
    const collection = vault.get(name) ?? new VaultCollection()
    vault.set(name, collection)
    return collection
  }
  return (request, { phone, device }) => {
    const answers = childrenOf(findChild(request, 'sync')).map(asked => {
      const { name = '' } = asked.attrs
      const collection = find(phone, name)
      const patch = bytesOf(findChild(asked, 'patch'))
      const isAccepted = Number(asked.attrs.version) === collection.version
      if (!patch) return answer(asked, collection, storage)
      if (!isAccepted) return refuse(asked, collection)
      collection.add(decode(SyncdPatch, patch))
      const news = node('collection', { name, version: String(collection.version) })
      notify(phone, device ?? phone, news)
      return news
    })
    return [node('sync', {}, answers)]
  }
}

function answer(
  { attrs }: BinaryNode,
  collection: VaultCollection,
  storage: MockStorage
): BinaryNode {
  const { name, version: known, return_snapshot: wantsSnapshot } = attrs
  if (wantsSnapshot === 'true' && collection.version > 0) {
    const { directPath, key, sha256, encryptedSha256, size } = storage.deposit(
      'app-state',
      encode(SyncdSnapshot, collection.snapshot())
    )
    const reference = encode(ExternalBlobReference, {
      directPath,
      mediaKey: key,
      fileSha256: sha256,
      fileEncSha256: encryptedSha256,
      fileSizeBytes: size
    })
    const attributes = { name, version: String(collection.version) }
    return node('collection', attributes, [node('snapshot', {}, reference)])
  }
  const start = Number(known)
  const patches = collection.patches.slice(start, start + PATCHES_PER_ANSWER)
  const hasMore = start + patches.length < collection.version
  return node(
    'collection',
    { name, version: known, has_more_patches: String(hasMore) },
    patches.length > 0 ? [describePatches(patches)] : undefined
  )
}

/** Another device was faster, so this one has to know what it did before trying again. */
function refuse({ attrs }: BinaryNode, collection: VaultCollection): BinaryNode {
  const { name, version } = attrs
  return node('collection', { name, version, type: 'error' }, [
    node('error', { code: '409', text: 'conflict' }),
    describePatches(collection.patches.slice(Number(version)))
  ])
}

function describePatches(patches: readonly proto.SyncdPatch[]): BinaryNode {
  return node(
    'patches',
    {},
    patches.map(patch => node('patch', {}, encode(SyncdPatch, patch)))
  )
}
