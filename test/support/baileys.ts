import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import type { MockPhone, MockServer } from '../../src/testing/index.ts'

/** Links Baileys to the phone, lets a friend talk with it and leaves its session in the folder. */
export async function talkWithBaileys(
  { url, rootKey }: MockServer,
  phone: MockPhone,
  friend: MockPhone,
  folder: string
): Promise<void> {
  const args = [folder, url, rootKey.toString('base64')]
  const bot = fork(new URL('baileys-bot.ts', import.meta.url), args)
  const ready = Promise.withResolvers<void>()
  bot.on('message', ({ qr }: { qr?: string }) => {
    if (qr) void phone.scan(qr)
    else ready.resolve()
  })
  await ready.promise
  await friend.send(phone, '¿quién eres?')
  assert.equal((await friend.next('message')).text, 'soy Baileys')
  bot.send('close')
  await once(bot, 'exit')
}
