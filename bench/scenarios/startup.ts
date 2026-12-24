import { runModule } from '../child.ts'
import { OPENERS, connectTo } from '../clients/index.ts'
import type { Storage } from '../clients/client.ts'
import type { LibraryName } from '../libraries.ts'
import { RemoteServer } from '../server/remote.ts'
import { BOT } from './conversation.ts'
import type { Measures } from './scenario.ts'

export interface StartupOptions {
  storage: Storage
  /** Times that the bot starts, each one in a new process. */
  starts: number
}

/** What the process of a bot sends when it is ready. In milliseconds. */
export interface Start {
  /** Loading the library and opening its store. */
  load: number
  /** Connecting with a session that was already linked, until messages can be sent. */
  connect: number
}

/** A bot that starts again with a session that it linked before. */
export async function measureStartup(
  library: LibraryName,
  { storage, starts }: StartupOptions
): Promise<Measures> {
  const server = await RemoteServer.start()
  const connect = await OPENERS[library](storage)
  const client = await connectTo(server, connect, BOT, () => undefined)
  await client.close()

  const args = [library, server.url, server.rootKey.toString('base64'), JSON.stringify(storage)]
  const all: Start[] = []
  for (let index = 0; index < starts; index++) all.push(await runModule<Start>('bot.ts', args))
  await server.stop()
  return { load: all.map(({ load }) => load), connect: all.map(({ connect }) => connect) }
}
