import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Client, renderQr, type Message } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'

const EXTENSIONS: Record<string, string | undefined> = {
  'application/pdf': '.pdf',
  'audio/ogg': '.ogg',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4'
}

/** Files of the history may not be in the servers any more. The phone is asked for them. */
async function archive(message: Message): Promise<void> {
  const { chat, content, id, sender, text, timestamp } = message
  const folder = join('archive', chat)
  await mkdir(folder, { recursive: true })
  let file: string | undefined
  if ('file' in content) {
    const [mimeType] = content.file.mimeType.split(';')
    // Whoever writes a message chooses its id, so it is not safe as a path.
    file = `${encodeURIComponent(id)}${EXTENSIONS[mimeType] ?? ''}`
    await message.downloadTo(join(folder, file))
  }
  const entry = { id, timestamp, from: sender.jid, type: content.type, text, file }
  await appendFile(join(folder, 'messages.jsonl'), `${JSON.stringify(entry)}\n`)
}

const client = new Client({ store: sqliteStore('archive.db'), history: 'recent' })

client.on('qr', ({ text }) => console.log(renderQr(text)))
client.on('error', error => console.error(error))
client.on('message', archive)
client.on('history', async ({ chat, messages, progress }) => {
  for (const message of messages) {
    await archive(message).catch((error: unknown) => console.error(message.id, error))
  }
  console.log(`${progress} %: ${messages.length} messages of ${chat}`)
})
process.once('SIGINT', () => void client.close())

await client.connect()
