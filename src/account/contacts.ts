import type { AppState } from '../app-state/app-state.ts'
import { Server, formatJid, isLid, toJid, toUserJid, userOf } from '../binary/jid.ts'
import {
  bytesOf,
  childrenOf,
  filterChildren,
  findChild,
  node,
  textOf,
  type BinaryNode
} from '../binary/node.ts'
import type { Link } from '../messages/link.ts'
import { personOf, type Person } from '../messages/person.ts'
import type { TrustTokens } from '../messages/trust-tokens.ts'
import { VerifiedNameCertificate, VerifiedNameDetails, decode } from '../proto/index.ts'
import { identify, type Identity } from '../session/identity.ts'
import { usync } from '../session/usync.ts'
import { joinWaits } from '../store/waits.ts'
import { saveSettings } from './settings.ts'

const BUSINESS = node('business', {}, [node('verified_name')])
const PROFILE_VERSION = '244'

export interface LookupResult {
  /** The number as it was given. */
  phone: string
  /** Undefined if the number does not have WhatsApp. */
  person: Person | undefined
  /** Name of a business, verified by WhatsApp. */
  businessName: string | undefined
}

export interface ContactInfo {
  person: Person
  /** Undefined if there is none, or if it is hidden from this account. */
  about: string | undefined
  /** Changes when the picture does. Undefined if there is none, or if it is hidden. */
  pictureId: string | undefined
  /** How many devices they use WhatsApp on. */
  devices: number
  businessName: string | undefined
}

export interface OpeningHours {
  day: 'fri' | 'mon' | 'sat' | 'sun' | 'thu' | 'tue' | 'wed'
  mode: 'allDay' | 'appointment' | 'hours'
  /** Minutes from midnight. */
  opens: number | undefined
  closes: number | undefined
}

export interface BusinessProfile {
  person: Person
  address: string | undefined
  description: string | undefined
  email: string | undefined
  websites: string[]
  categories: string[]
  timeZone: string | undefined
  hours: OpeningHours[]
}

const HOUR_MODES: Record<string, OpeningHours['mode'] | undefined> = {
  appointment_only: 'appointment',
  open_24h: 'allDay'
}

/** What WhatsApp knows about other people, and the names that this account gives them. */
export class Contacts {
  private readonly link: Link
  private readonly tokens: TrustTokens
  private readonly state: AppState

  /** @internal */
  constructor(link: Link, { tokens, state }: { tokens: TrustTokens; state: AppState }) {
    this.link = link
    this.tokens = tokens
    this.state = state
  }

  /** Adds somebody to the contacts of the account, or changes the name that they have there. */
  async save(person: string, name: string): Promise<void> {
    const { jid, phone, username } = await this.find(person)
    const names = { fullName: name, firstName: name.split(' ', 1)[0] }
    if (!phone) {
      const value = { lidContactAction: { ...names, username } }
      await saveSettings(this.state, [{ name: 'lid_contact', subject: [jid], value }])
      return
    }
    const lidJid = isLid(jid) ? jid : undefined
    const value = { contactAction: { ...names, lidJid, saveOnPrimaryAddressbook: true } }
    await saveSettings(this.state, [{ name: 'contact', subject: [phone], value }])
  }

  /** Removes somebody from the contacts of the account. */
  async forget(person: string): Promise<void> {
    const { jid, phone } = await this.find(person)
    const name = phone ? 'contact' : 'lid_contact'
    await saveSettings(this.state, [{ name, subject: [phone ?? jid], value: undefined }])
  }

  /** Tells which phone numbers have WhatsApp. */
  async lookup(phones: readonly string[]): Promise<LookupResult[]> {
    const numbers = phones.map(phone => userOf(toJid(phone)))
    const answers = await usync(this.link.ask, {
      mode: 'query',
      context: 'interactive',
      protocols: [node('contact', { addressing_mode: 'lid' }), BUSINESS],
      users: numbers.map(number =>
        node('user', {}, [node('contact', {}, formatJid(number, Server.Legacy))])
      )
    })
    const { addresses } = this.link
    await addresses.load(answers.flatMap(({ attrs }) => [attrs.jid ?? '', attrs.pn_jid ?? '']))
    const found = new Map<string, BinaryNode>()
    for (const answer of answers) {
      const contact = findChild(answer, 'contact')
      const { jid = '', pn_jid: phone } = answer.attrs
      if (contact?.attrs.type !== 'in') continue
      addresses.learn(jid, phone)
      // Some countries write the same number in two ways, so what was asked is what counts.
      found.set(userOf(textOf(contact) ?? phone ?? jid), answer)
    }
    return phones.map((phone, index) => {
      const answer = found.get(numbers[index])
      return {
        phone,
        person: answer && personOf(addresses, answer.attrs.jid ?? ''),
        businessName: answer && readBusinessName(answer)
      }
    })
  }

  /** Reads what people show about themselves. */
  async info(people: readonly string[]): Promise<ContactInfo[]> {
    const { addresses, ask } = this.link
    const jids = people.map(person => toUserJid(toJid(person)))
    await addresses.load(jids)
    await joinWaits(jids.map(jid => this.tokens.loadPerson(jid)))
    const answers = await usync(ask, {
      mode: 'full',
      context: 'background',
      protocols: [
        BUSINESS,
        node('status'),
        node('picture'),
        node('devices', { version: '2' }),
        node('lid'),
        node('username')
      ],
      users: jids.map(jid => {
        const token = this.tokens.tokenOf(jid)
        return node('user', { jid }, token && [node('tctoken', {}, token)])
      })
    })
    return answers.map(answer => {
      const { jid = '' } = answer.attrs
      const lid = isLid(jid) ? jid : findChild(answer, 'lid')?.attrs.val
      addresses.learn(jid, lid)
      addresses.learnUsername(lid, textOf(findChild(answer, 'username')))
      return {
        person: personOf(addresses, jid),
        about: textOf(findChild(answer, 'status')) || undefined,
        pictureId: findChild(answer, 'picture')?.attrs.id,
        devices: childrenOf(findChild(findChild(answer, 'devices'), 'device-list')).length,
        businessName: readBusinessName(answer)
      }
    })
  }

  /** Undefined if the account is not of a business. */
  async businessProfile(person: string): Promise<BusinessProfile | undefined> {
    const { addresses, ask } = this.link
    const jid = toUserJid(toJid(person))
    await addresses.load([jid])
    const response = await ask({
      xmlns: 'w:biz',
      type: 'get',
      content: [node('business_profile', { v: PROFILE_VERSION }, [node('profile', { jid })])]
    })
    const profile = findChild(findChild(response, 'business_profile'), 'profile')
    if (!profile) return undefined
    const text = (tag: string) => textOf(findChild(profile, tag)) || undefined
    const hours = findChild(profile, 'business_hours')
    return {
      person: personOf(addresses, jid),
      address: text('address'),
      description: text('description'),
      email: text('email'),
      websites: textsOf(filterChildren(profile, 'website')),
      categories: textsOf(childrenOf(findChild(profile, 'categories'))),
      timeZone: hours?.attrs.timezone,
      hours: filterChildren(hours, 'business_hours_config').map(readHours)
    }
  }

  /** Contacts are kept by phone number, except for those who hide it. */
  private async find(person: string): Promise<Identity> {
    const { addresses, ask, devices } = this.link
    // The first time, this is also how the private identifier of a person becomes known.
    await devices.load([toUserJid(toJid(person))])
    const [identity] = await identify([person], addresses, ask)
    return identity
  }
}

function readHours({ attrs }: BinaryNode): OpeningHours {
  return {
    day: attrs.day_of_week as OpeningHours['day'],
    mode: HOUR_MODES[attrs.mode ?? ''] ?? 'hours',
    opens: attrs.open_time ? Number(attrs.open_time) : undefined,
    closes: attrs.close_time ? Number(attrs.close_time) : undefined
  }
}

function textsOf(nodes: readonly BinaryNode[]): string[] {
  return nodes.map(textOf).filter(text => text !== undefined)
}

function readBusinessName(user: BinaryNode): string | undefined {
  const certificate = bytesOf(findChild(findChild(user, 'business'), 'verified_name'))
  if (!certificate) return undefined
  const { details } = decode(VerifiedNameCertificate, certificate)
  return details && decode(VerifiedNameDetails, details).verifiedName
}
