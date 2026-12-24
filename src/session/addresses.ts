import {
  Server,
  deviceOf,
  formatJid,
  isLid,
  isPhone,
  serverOf,
  toUserJid,
  userOf
} from '../binary/jid.ts'
import type { RecordFormat, Records } from '../store/records.ts'
import type { SessionStore } from '../store/session-store.ts'
import { joinWaits } from '../store/waits.ts'

const MAX_ADDRESSES = 4096

const text: RecordFormat<string> = {
  restore: bytes => bytes.toString(),
  serialize: value => Buffer.from(value)
}

/**
 * WhatsApp is replacing phone numbers with private identifiers (LID), and both are still in use.
 * This remembers which ones belong to the same person, and the username of whoever has one, which
 * is what identifies those who hide their number.
 */
export class AddressBook {
  private readonly lids: Records<string>
  private readonly phones: Records<string>
  private readonly usernames: Records<string>

  constructor(storage: SessionStore) {
    this.lids = storage.records('lid', MAX_ADDRESSES, text)
    this.phones = storage.records('phone', MAX_ADDRESSES, text)
    this.usernames = storage.records('username', MAX_ADDRESSES, text)
  }

  load(jids: readonly string[]): Promise<void> | undefined {
    const lids = jids.filter(isLid).map(userOf)
    return joinWaits([
      this.lids.load(jids.filter(isPhone).map(userOf)),
      this.phones.load(lids),
      this.usernames.load(lids)
    ])
  }

  /** Learns that a phone number and an identifier are the same person, in any order. */
  learn(left: string | undefined, right: string | undefined): void {
    if (!left || !right) return
    const [phone, lid] = isPhone(left) ? [left, right] : [right, left]
    if (!isPhone(phone) || !isLid(lid)) return
    const [phoneUser, lidUser] = [userOf(phone), userOf(lid)]
    if (this.lids.get(phoneUser) === lidUser && this.phones.get(lidUser) === phoneUser) return
    this.lids.set(phoneUser, lidUser)
    this.phones.set(lidUser, phoneUser)
  }

  /** WhatsApp gives usernames with private identifiers. An empty one means that there is none. */
  learnUsername(lid: string | undefined, username: string | undefined): void {
    if (!lid || !isLid(lid) || username === undefined) return
    const user = userOf(lid)
    if (username === (this.usernames.get(user) ?? '')) return
    if (username === '') this.usernames.delete(user)
    else this.usernames.set(user, username)
  }

  /** The private identifier of a user, if it is known and loaded. */
  lidOf(jid: string): string | undefined {
    if (serverOf(jid) !== Server.User) return isLid(jid) ? toUserJid(jid) : undefined
    const user = this.lids.get(userOf(jid))
    return user && formatJid(user, Server.Lid)
  }

  /**
   * Name under which the Signal session with a device is kept. The same session serves for both
   * identifiers of a person, and also for the devices that Meta hosts for a business.
   */
  signalAddress(device: string): string {
    const server = serverOf(device)
    if (server === Server.User || server === Server.Hosted) {
      const lid = this.lids.get(userOf(device))
      return formatJid(lid ?? userOf(device), lid ? Server.Lid : Server.User, deviceOf(device))
    }
    if (server === Server.HostedLid) return formatJid(userOf(device), Server.Lid, deviceOf(device))
    return device
  }

  /** The phone number of a user, if it is known and loaded. */
  phoneOf(jid: string): string | undefined {
    if (!isLid(jid)) return isPhone(jid) ? toUserJid(jid) : undefined
    const user = this.phones.get(userOf(jid))
    return user && formatJid(user, Server.User)
  }

  /** The username of a user, if they have one and it is known and loaded. */
  usernameOf(jid: string): string | undefined {
    const user = isLid(jid) ? userOf(jid) : this.lids.get(userOf(jid))
    return user && this.usernames.get(user)
  }
}
