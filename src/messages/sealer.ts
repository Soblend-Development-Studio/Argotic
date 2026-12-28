import { setImmediate as nextTurn } from 'node:timers/promises'
import { serverOf } from '../binary/jid.ts'
import { node, type Attributes, type BinaryNode } from '../binary/node.ts'
import { BoundedMap } from '../bounded-map.ts'
import { fetchBundles } from '../session/prekeys.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { Link } from './link.ts'
import { pad } from './padding.ts'
import { loadSessions } from './signal-sessions.ts'

/** Encrypting for a device takes up to half a millisecond when its session has to be started. */
const DEVICES_PER_TURN = 16
const RESTART_INTERVAL_MS = 3_600_000
const MAX_RESTARTS_REMEMBERED = 256

/** A device and the name of the session with it. */
export interface Target {
  device: string
  address: string
}

export interface Envelopes {
  nodes: BinaryNode[]
  sealed: Target[]
  /** Somebody will start a session with this message and needs to know who we are. */
  introduces: boolean
}

/** Keeps a session with every device that receives messages, and encrypts for them. */
export class Sealer {
  private readonly link: Link
  private readonly restarts = new BoundedMap<number>(MAX_RESTARTS_REMEMBERED)

  constructor(link: Link) {
    this.link = link
  }

  /** Without this device. The owners of the others must be loaded in the address book. */
  targetsFor(devices: readonly string[]): Target[] {
    const { addresses } = this.link
    return devices
      .filter(device => !this.isThisDevice(device))
      .map(device => ({ device, address: addresses.signalAddress(device) }))
  }

  /**
   * Finds out the devices of these people. Everybody has a phone, so the keys of the ones that are
   * new are asked for at the same time. That needs their private identifier, because WhatsApp does
   * not give keys for a number.
   */
  async discover(people: readonly string[]): Promise<void> {
    const { addresses, devices } = this.link
    await devices.recall(people)
    const phones = people
      .filter(person => !devices.isKnown(person))
      .map(person => addresses.lidOf(person))
      .filter(phone => phone !== undefined)
    await Promise.all([devices.load(people), this.openSessions(this.targetsFor(phones))])
  }

  /** The ones that already have a session. */
  async reachable(targets: readonly Target[]): Promise<Target[]> {
    const { sessions } = this.link.keyRing
    await this.loadSessions(targets)
    return targets.filter(({ address }) => sessions.get(address))
  }

  /** Starts a session with every device that does not have one. */
  async openSessions(targets: readonly Target[]): Promise<void> {
    const { keyRing, ask } = this.link
    await this.loadSessions(targets)
    const strangers = targets.filter(({ address }) => !keyRing.sessions.get(address))
    if (strangers.length === 0) return
    const bundles = await fetchBundles(ask, strangers.map(nameForKeys))
    let started = 0
    for (const target of strangers) {
      const bundle = bundles.get(nameForKeys(target))
      if (!bundle) continue
      if (++started % DEVICES_PER_TURN === 0) await nextTurn()
      // A message from them may have started one in the meantime.
      if (!keyRing.sessions.get(target.address)) keyRing.start(target.address, bundle)
    }
  }

  /** Starts another session if the device sent its keys, or if the current one does not work. */
  async renewSession(
    target: Target,
    attempt: number,
    bundle: PreKeyBundle | undefined
  ): Promise<void> {
    const { keyRing } = this.link
    const { address } = target
    await keyRing.sessions.load([address])
    if (bundle) {
      keyRing.start(address, bundle)
      return
    }
    const restartedAt = this.restarts.get(address) ?? 0
    if (attempt > 1 && Date.now() - restartedAt > RESTART_INTERVAL_MS) {
      this.restarts.set(address, Date.now())
      keyRing.sessions.delete(address)
    }
    await this.openSessions([target])
  }

  /** Devices without a session, because they published no keys, are left out. */
  async encryptFor(
    targets: readonly Target[],
    plaintextFor: (device: string) => Uint8Array,
    { envelope }: { envelope: Attributes }
  ): Promise<Envelopes> {
    const { keyRing } = this.link
    const envelopes: Envelopes = { nodes: [], sealed: [], introduces: false }
    for (let start = 0; start < targets.length; start += DEVICES_PER_TURN) {
      if (start > 0) await nextTurn()
      const part = targets.slice(start, start + DEVICES_PER_TURN)
      await keyRing.sessions.load(part.map(({ address }) => address))
      for (const target of part) {
        const { device, address } = target
        if (!keyRing.sessions.get(address)) continue
        const { type, body } = keyRing.encrypt(address, pad(plaintextFor(device)))
        envelopes.introduces ||= type === 'pkmsg'
        envelopes.nodes.push(
          node('to', { jid: device }, [node('enc', { ...envelope, type }, body)])
        )
        envelopes.sealed.push(target)
      }
    }
    return envelopes
  }

  private async loadSessions(targets: readonly Target[]): Promise<void> {
    await loadSessions(
      this.link,
      targets.map(({ device }) => device)
    )
  }

  private isThisDevice(device: string): boolean {
    const { jid, lid } = this.link.account
    return device === jid || device === lid
  }
}

/** Keys are asked for by private identifier whenever it is known. */
function nameForKeys({ device, address }: Target): string {
  return isHosted(device) ? device : address
}

export function isHosted(device: string): boolean {
  return serverOf(device).startsWith('hosted')
}
