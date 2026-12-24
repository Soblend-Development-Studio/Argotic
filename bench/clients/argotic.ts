import { join } from 'node:path'
import type { Store } from '../../src/store/store.ts'
import { loadArgotic } from '../libraries.ts'
import type { BenchClient, Connect, Storage } from './client.ts'

export async function openArgotic(storage: Storage): Promise<Connect> {
  const { Client, memoryStore } = await loadArgotic('index.js')
  const store = storage.kind === 'memory' ? memoryStore() : await openSqlite(storage.folder)
  return async ({ session, url, rootKey, onQr, onText }): Promise<BenchClient> => {
    const client = new Client({ store, session, server: { url, rootKey } })
    client.on('qr', ({ text }) => onQr(text))
    client.on('message', ({ chat, fromMe, text }) => {
      if (!fromMe && text !== undefined) onText(chat, text)
    })
    await client.connect()
    return {
      send: (chat, text) => client.send(chat, text),
      close: () => client.close()
    }
  }
}

async function openSqlite(folder: string): Promise<Store> {
  const { sqliteStore } = await loadArgotic('store/sqlite.js')
  return sqliteStore(join(folder, 'argotic.db'))
}
