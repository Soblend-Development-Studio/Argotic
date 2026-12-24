import type { LibraryName } from '../libraries.ts'
import type { RemoteServer } from '../server/remote.ts'
import { openArgotic } from './argotic.ts'
import { openBaileys } from './baileys.ts'
import type { BenchClient, Connect, Storage } from './client.ts'

export const OPENERS: Record<LibraryName, (storage: Storage) => Promise<Connect>> = {
  argotic: openArgotic,
  baileys: openBaileys
}

/** Connects a session that belongs to the phone with this number. The first time, links it. */
export function connectTo(
  server: RemoteServer,
  connect: Connect,
  number: string,
  onText: (chat: string, text: string) => void
): Promise<BenchClient> {
  const { url, rootKey } = server
  const onQr = (qr: string) => void server.ask('link', number, qr)
  return connect({ session: number, url, rootKey, onQr, onText })
}
