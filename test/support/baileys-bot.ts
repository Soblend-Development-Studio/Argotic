import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { makeWASocket, useMultiFileAuthState, type UserFacingSocketConfig } from 'baileys'

/**
 * A bot made with Baileys that answers one message. It has a process of its own because, once it is
 * closed, Baileys leaves timers behind that would not let the tests end.
 */
const [folder, url, rootKey] = process.argv.slice(2)

const ignore = (): void => undefined
const logger: NonNullable<UserFacingSocketConfig['logger']> = {
  level: 'silent',
  child: () => logger,
  trace: ignore,
  debug: ignore,
  info: ignore,
  warn: ignore,
  error: ignore
}

const { state, saveCreds } = await useMultiFileAuthState(folder)
const socket = makeWASocket({
  auth: state,
  logger,
  waWebSocketUrl: url,
  noiseCertificateRoot: { publicKey: Buffer.from(rootKey, 'base64'), serial: 0 },
  autoConnect: false
})
socket.ev.on('connection.update', ({ qr }) => {
  if (qr) process.send!({ qr })
})
socket.ev.on('messages.upsert', ({ messages }) => {
  for (const { key } of messages) {
    if (!key.fromMe) void socket.sendMessage(key.remoteJid!, { text: 'soy Baileys' })
  }
})
await socket.connect()
while (!state.creds.myAppStateKeyId) await sleep(5)
process.send!({ ready: true })
await once(process, 'message')
await socket.destroy()
await saveCreds()
process.exit()
