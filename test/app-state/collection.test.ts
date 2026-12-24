import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { StateKeysMissing } from '../../src/app-state/keys.ts'
import type { StateChange } from '../../src/app-state/mutations.ts'
import { SharedCollection } from '../../src/app-state/shared-collection.ts'
import { childrenOf, node, type BinaryNode } from '../../src/binary/node.ts'
import type { Media } from '../../src/media/media.ts'
import type { Link } from '../../src/messages/link.ts'
import {
  ExternalBlobReference,
  SyncdPatch,
  decode,
  encode,
  type proto
} from '../../src/proto/index.ts'
import type { Query } from '../../src/session/queries.ts'
import { memoryStore } from '../../src/store/memory.ts'
import { SessionStore } from '../../src/store/session-store.ts'

interface Vector {
  keyId: string
  keyData: string
  patches: {
    patch: string
    index: string[]
    removed: boolean
    value?: proto.SyncActionValue
    version: number
    hash: string
  }[]
  snapshot: string
}

const vector = JSON.parse(
  readFileSync(new URL('../fixtures/app-state.json', import.meta.url), 'utf8')
) as Vector
const NAME = 'regular_low'
const LAST = vector.patches.length

type Attributes = BinaryNode['attrs']

/** Patches of the vector, from the one that follows a version to the one that reaches another. */
function patchesFrom(start: number, end = LAST): BinaryNode {
  const patches = vector.patches.slice(start, end)
  return node(
    'patches',
    {},
    patches.map(({ patch }) => node('patch', {}, Buffer.from(patch, 'base64')))
  )
}

const snapshot = node('snapshot', {}, encode(ExternalBlobReference, { directPath: '/snapshot' }))

/** A collection whose server answers what the test says, in order. */
async function createCollection({ hasKey = true }: { hasKey?: boolean } = {}) {
  const errors: unknown[] = []
  const storage = new SessionStore(memoryStore(), 'test', {
    onError: error => errors.push(error)
  })
  if (hasKey) {
    storage.journal.put('app-state-key', vector.keyId, Buffer.from(vector.keyData, 'base64'))
  }
  storage.journal.put('app-state-key', '000000000001', Buffer.alloc(32, 1))
  await storage.journal.settled()
  const answers: [Attributes, BinaryNode[]][] = []
  const requests: Attributes[] = []
  const announced: (StateChange & { isInitial: boolean })[] = []
  const link = {
    storage,
    now: 1_700_000_000_000,
    account: { jid: '5215550001:3@s.whatsapp.net', lid: undefined },
    ask: ({ content }: Query) => {
      const [collection] = childrenOf((content as BinaryNode[])[0])
      requests.push(collection.attrs)
      const [attributes, children] = answers.shift()!
      const answer = node('collection', { name: NAME, ...attributes }, children)
      return Promise.resolve(node('iq', {}, [node('sync', {}, [answer])]))
    }
  }
  const media = { download: () => Promise.resolve(Buffer.from(vector.snapshot, 'base64')) }
  const collection = new SharedCollection(NAME, {
    link: link as unknown as Link,
    media: media as unknown as Media,
    announce: (changes, isInitial) => {
      announced.push(...changes.map(change => ({ ...change, isInitial })))
      return Promise.resolve()
    },
    onError: error => errors.push(error)
  })
  const stored = async () => {
    const record = await storage.read('app-state', NAME)
    return record && { version: record.readUIntBE(0, 6), hash: record.toString('base64', 6) }
  }
  return { collection, answers, requests, announced, errors, stored }
}

const expected = vector.patches.map(({ index, removed, value, version }, position) => ({
  index,
  value: removed ? undefined : { timestamp: 1_700_000_000_000 + position, ...value },
  version
}))
const contents = (changes: StateChange[]) =>
  changes.map(({ index, value, version }) => ({ index, value, version }))

test('follows the changes that another library wrote', async () => {
  const { collection, answers, requests, announced, errors, stored } = await createCollection()
  for (const [position, { hash }] of vector.patches.entries()) {
    answers.push([{ version: String(position) }, [patchesFrom(position, position + 1)]])
    await collection.catchUp()
    assert.deepEqual(await stored(), { version: position + 1, hash })
  }
  assert.deepEqual(contents(announced), expected)
  assert.deepEqual(
    announced.map(({ isInitial }) => isInitial),
    [true, false, false, false, false]
  )
  assert.deepEqual(requests[0], { name: NAME, version: '0', return_snapshot: 'true' })
  assert.deepEqual(requests[1], { name: NAME, version: '1', return_snapshot: 'false' })
  assert.equal(collection.version, LAST)
  assert.deepEqual(errors, [])
})

test('starts from a complete copy, and goes on with what is newer', async () => {
  const { collection, answers, announced, errors, stored } = await createCollection()
  answers.push([{ version: '5' }, [snapshot]])
  await collection.catchUp()
  assert.deepEqual(await stored(), { version: LAST, hash: vector.patches.at(-1)!.hash })
  assert.deepEqual(contents(announced), [expected[2], expected[4]])
  assert.ok(announced.every(({ isInitial }) => isInitial))
  assert.deepEqual(errors, [])
})

test('asks until there is nothing more', async () => {
  const { collection, answers, requests, announced } = await createCollection()
  answers.push([{ version: '0', has_more_patches: 'true' }, [patchesFrom(0, 2)]])
  answers.push([{ version: '2', has_more_patches: 'true' }, [patchesFrom(2, 4)]])
  answers.push([{ version: '4', has_more_patches: 'false' }, [patchesFrom(4)]])
  await collection.catchUp()
  assert.deepEqual(contents(announced), expected)
  assert.deepEqual(
    requests.map(({ version }) => version),
    ['0', '2', '4']
  )

  answers.push([{ version: '5', has_more_patches: 'true' }, []])
  await assert.rejects(collection.catchUp(), { code: 'APP_STATE_FAILED' })
  assert.equal(collection.isOutdated, true)
})

test('remembers that nobody has used a collection', async () => {
  const { collection, answers, requests, stored } = await createCollection()
  answers.push([{ version: '0' }, []], [{ version: '0' }, []])
  await collection.catchUp()
  assert.equal((await stored())?.version, 0)
  await collection.catchUp()
  assert.equal(requests[1].return_snapshot, 'false')
})

test('starts again when a change is missing or is not authentic', async () => {
  const altered = decode(SyncdPatch, Buffer.from(vector.patches[1].patch, 'base64'))
  altered.patchMac = Buffer.alloc(32)
  const forged = node('patches', {}, [node('patch', {}, encode(SyncdPatch, altered))])
  const gap = node('patches', {}, [
    node('patch', {}, encode(SyncdPatch, { ...altered, version: { version: 4 } }))
  ])
  for (const damaged of [forged, gap]) {
    const { collection, answers, requests, announced, errors, stored } = await createCollection()
    answers.push([{ version: '0' }, [patchesFrom(0, 1)]])
    await collection.catchUp()
    announced.length = 0
    answers.push([{ version: '1' }, [damaged]], [{ version: '5' }, [snapshot]])
    await collection.catchUp()
    assert.equal(requests.at(-1)?.return_snapshot, 'true')
    assert.deepEqual(contents(announced), [expected[2], expected[4]])
    assert.equal((await stored())?.version, LAST)
    assert.deepEqual(errors, [])

    // A second time there is nothing better to ask for.
    const other = await createCollection()
    other.answers.push([{ version: '1' }, [gap]])
    await assert.rejects(other.collection.catchUp(), { code: 'APP_STATE_FAILED' })
    assert.equal(await other.stored(), undefined)
  }
})

test('says which keys are missing, and loses nothing', async () => {
  const { collection, answers, announced, stored } = await createCollection({ hasKey: false })
  answers.push([{ version: '0' }, [patchesFrom(0)]])
  await assert.rejects(collection.catchUp(), (error: unknown) => {
    assert.ok(error instanceof StateKeysMissing)
    assert.deepEqual(
      error.ids.map(id => id.toString('hex')),
      [vector.keyId]
    )
    return true
  })
  assert.equal(collection.isOutdated, true)
  assert.deepEqual([announced, await stored()], [[], undefined])
})

test('waits when the server is busy, and gives up when it refuses', async context => {
  // These waits do not keep a process alive by themselves, because a connection already does.
  const alive = setInterval(() => undefined, 1000)
  context.after(() => clearInterval(alive))
  const { collection, answers, requests } = await createCollection()
  const refusal = (code: string, backoff?: string): [Attributes, BinaryNode[]] => [
    { type: 'error', version: '0' },
    [node('error', { code, text: 'no', backoff })]
  ]
  answers.push(refusal('429', '0'), refusal('503', '0'), [{ version: '0' }, [patchesFrom(0)]])
  await collection.catchUp()
  assert.equal(collection.version, LAST)
  assert.equal(requests.length, 3)

  answers.push(refusal('400'))
  await assert.rejects(collection.catchUp(), { code: 'QUERY_FAILED', status: 400 })
})

test('leaves out what cannot be read', async () => {
  const { collection, answers, announced, errors, stored } = await createCollection()
  const [first] = vector.patches
  const patch = decode(SyncdPatch, Buffer.from(first.patch, 'base64'))
  const [{ record }] = patch.mutations!
  // Encrypted for another index, which only somebody without the keys of the account would do.
  record!.index = { blob: Buffer.alloc(32, 7) }
  const damaged = node('patches', {}, [node('patch', {}, encode(SyncdPatch, patch))])
  answers.push([{ version: '0' }, [damaged]])
  await collection.catchUp()
  assert.deepEqual(announced, [])
  assert.match((errors[0] as Error).message, /include 1 that cannot be read/)
  assert.deepEqual(await stored(), { version: 1, hash: first.hash })
})
