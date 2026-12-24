import { randomBytes } from 'node:crypto'
import type { Device, Encrypted } from '../engines/engine.ts'
import { ENGINES } from '../engines/index.ts'
import type { LibraryName } from '../libraries.ts'
import { andThen, timeEach } from '../stopwatch.ts'
import type { Measures } from './scenario.ts'

export interface SignalOptions {
  warmUp: number
  count: number
}

const ANA = '90071992547'
const BOT = '80071992500'

/** A short text once it is encoded and padded. */
const PLAINTEXT_SIZE = 110

/**
 * Two devices of the same library that write to each other. Everything includes storing the new
 * keys in memory. Results in microseconds.
 */
export async function measureSignal(
  library: LibraryName,
  options: SignalOptions
): Promise<Measures> {
  const engine = await ENGINES[library]()
  const [ana, bot] = await Promise.all([engine.createDevice(), engine.createDevice()])
  const texts = Array.from({ length: options.warmUp + options.count }, () =>
    randomBytes(PLAINTEXT_SIZE)
  )
  await introduce(ana, bot, texts[0])

  // One after another in the same direction, so the keys come from the same chain.
  const sent: Encrypted[] = []
  const encrypt = await timeEach(
    options,
    index => bot.encrypt(ANA, texts[index]),
    message => sent.push(message)
  )
  const decrypt = await timeEach(options, index => ana.decrypt(BOT, sent[index]))

  // Taking turns: every message brings a new key, which the answer must reply with another one.
  let last = await ana.encrypt(BOT, texts[0])
  const answer = await timeEach(
    options,
    index => {
      const [self, other] = index % 2 === 0 ? [bot, ANA] : [ana, BOT]
      return andThen(self.decrypt(other, last), () => self.encrypt(other, texts[index]))
    },
    message => (last = message)
  )

  const first = await bot.encryptForGroup(BOT, texts[0])
  await ana.acceptGroupKey(BOT, first.share)
  const shared: Uint8Array[] = []
  const encryptGroup = await timeEach(
    options,
    index => bot.encryptForGroup(BOT, texts[index]),
    ({ body }) => shared.push(body)
  )
  const decryptGroup = await timeEach(options, index => ana.decryptFromGroup(BOT, shared[index]))
  return { encrypt, decrypt, answer, encryptGroup, decryptGroup }
}

/** Until both sides have answered, messages carry what is needed to start the session. */
async function introduce(ana: Device, bot: Device, text: Buffer): Promise<void> {
  await ana.start(BOT, bot.bundle)
  await bot.decrypt(ANA, await ana.encrypt(BOT, text))
  await ana.decrypt(BOT, await bot.encrypt(ANA, text))
  const check = await bot.decrypt(ANA, await ana.encrypt(BOT, text))
  if (!text.equals(check)) throw new Error('The conversation could not be started')
}
