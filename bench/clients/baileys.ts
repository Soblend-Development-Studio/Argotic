import { join } from 'node:path'
import type {
  AuthenticationState,
  SignalDataSet,
  SignalKeyStore,
  UserFacingSocketConfig
} from 'baileys'
import type { BenchClient, Connect, Storage } from './client.ts'

type Logger = NonNullable<UserFacingSocketConfig['logger']>

interface Auth {
  state: AuthenticationState
  saveCreds(): unknown
  close(): void
}

const ignore = (): void => undefined
export const silent: Logger = {
  level: 'silent',
  child: () => silent,
  trace: ignore,
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore
}

export async function openBaileys(storage: Storage): Promise<Connect> {
  const { default: makeWASocket, initAuthCreds, useSqliteAuthState } = await import('baileys')

  const openAuth = async (session: string): Promise<Auth> => {
    if (storage.kind === 'sqlite') {
      return useSqliteAuthState({ dbPath: join(storage.folder, `baileys-${session}.db`) })
    }
    const state = { creds: initAuthCreds(), keys: memoryKeys() }
    return { state, saveCreds: ignore, close: ignore }
  }

  return async ({ session, url, rootKey, onQr, onText }): Promise<BenchClient> => {
    const { state, saveCreds, close } = await openAuth(session)
    const socket = makeWASocket({
      auth: state,
      logger: silent,
      waWebSocketUrl: url,
      noiseCertificateRoot: { publicKey: rootKey, serial: 0 },
      autoConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false
    })
    socket.ev.on('creds.update', saveCreds)
    socket.ev.on('connection.update', ({ qr }) => {
      if (qr) onQr(qr)
    })
    socket.ev.on('messages.upsert', ({ messages }) => {
      for (const { key, message } of messages) {
        const text = message?.conversation ?? message?.extendedTextMessage?.text
        if (!key.fromMe && text) onText(key.remoteJid!, text)
      }
    })
    await socket.connect()
    return {
      send: (chat, text) => socket.sendMessage(chat, { text }),
      close: async () => {
        await socket.destroy()
        close()
      }
    }
  }
}

/** Baileys has no store in memory of its own. This one does the least that is possible. */
export function memoryKeys(): SignalKeyStore {
  const records = new Map<string, unknown>()
  return {
    get: (type, ids) => {
      const found: Record<string, never> = {}
      for (const id of ids) {
        const value = records.get(`${type}/${id}`)
        if (value !== undefined) found[id] = value as never
      }
      return Promise.resolve(found)
    },
    set: (data: SignalDataSet) => {
      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries)) {
          if (value === null) records.delete(`${type}/${id}`)
          else records.set(`${type}/${id}`, value)
        }
      }
      return Promise.resolve()
    }
  }
}
