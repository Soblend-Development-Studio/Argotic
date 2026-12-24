import { deviceOf, isLid, withDevice } from '../binary/jid.ts'
import type { Link } from './link.ts'

/**
 * Brings to memory the sessions with some devices, whose owners must be loaded in the address book.
 * One that was started when only a phone number was known is moved to the private identifier, which
 * is where it is looked for from then on.
 */
export function loadSessions(link: Link, devices: readonly string[]): Promise<void> | undefined {
  const { addresses, keyRing } = link
  const { sessions } = keyRing
  const wait = sessions.load(devices.map(device => addresses.signalAddress(device)))
  if (wait) return wait.then(() => loadSessions(link, devices))
  const moved = new Map<string, string>()
  for (const device of devices) {
    const address = addresses.signalAddress(device)
    if (sessions.get(address) || !isLid(address)) continue
    const phone = addresses.phoneOf(address)
    if (phone) moved.set(withDevice(phone, deviceOf(address)), address)
  }
  if (moved.size === 0) return undefined
  const more = sessions.load([...moved.keys()])
  if (more) return more.then(() => loadSessions(link, devices))
  for (const [former, address] of moved) {
    const session = sessions.get(former)
    if (!session) continue
    sessions.set(address, session)
    sessions.delete(former)
  }
  return undefined
}
