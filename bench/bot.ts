import { finishWith } from './child.ts'
import { OPENERS } from './clients/index.ts'
import type { Storage } from './clients/client.ts'
import type { LibraryName } from './libraries.ts'
import { BOT } from './scenarios/conversation.ts'
import type { Start } from './scenarios/startup.ts'

/** A bot that measures how long it takes to be ready, says it, and ends. */
const [library, url, rootKey, storage] = process.argv.slice(2)

const startedAt = performance.now()
const connect = await OPENERS[library as LibraryName](JSON.parse(storage) as Storage)
const loadedAt = performance.now()
const client = await connect({
  session: BOT,
  url,
  rootKey: Buffer.from(rootKey, 'base64'),
  onQr: () => {
    throw new Error('The session was not stored')
  },
  onText: () => undefined
})
const start: Start = { load: loadedAt - startedAt, connect: performance.now() - loadedAt }
await client.close()
finishWith(start)
