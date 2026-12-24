import { Client, renderQr } from 'argotic'
import { sqliteStore } from 'argotic/store/sqlite'
import { attend } from './bot.ts'

const client = new Client({ store: sqliteStore('bot.db'), device: { name: 'Pizzeria' } })
attend(client)

client.on('qr', ({ text }) => console.log(renderQr(text)))
client.on('error', error => console.error(error))
client.on('connection', state => {
  console.log(state.status)
  if (state.status === 'closed' && state.reason) process.exitCode = 1
})
process.once('SIGINT', () => void client.close())

await client.connect()
