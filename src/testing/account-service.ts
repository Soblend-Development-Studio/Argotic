import { isGroup } from '../binary/jid.ts'
import { bytesOf, childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { MockBusiness, MockPhone } from './phone.ts'
import { ServiceError, tokenService, type Service } from './services.ts'
import type { Directory } from './switchboard.ts'

/** Privacy settings, and the tokens that people give to those they talk to. */
export function privacyService(directory: Directory): Service {
  const answerTokens = tokenService(directory)
  return (request, requester) => {
    const { phone } = requester
    const settings = findChild(request, 'privacy')
    if (!settings) return answerTokens(request, requester)
    if (request.attrs.type === 'get') {
      const categories = [...phone.privacy].map(([name, value]) =>
        node('category', { name, value })
      )
      return [node('privacy', {}, categories)]
    }
    for (const { attrs } of childrenOf(settings)) phone.privacy.set(attrs.name!, attrs.value!)
    return [settings]
  }
}

export const defaultTimerService: Service = (request, { phone }) => {
  phone.defaultTimer = Number(findChild(request, 'disappearing_mode')?.attrs.duration)
  return undefined
}

export function blocklistService(directory: Directory): Service {
  return (request, { phone }) => {
    const change = findChild(request, 'item')
    if (change) {
      const { jid = '', action } = change.attrs
      const person = directory.findPhone(jid)
      if (!person) throw new ServiceError(404, 'item-not-found')
      phone.blocked[action === 'block' ? 'add' : 'delete'](person)
    }
    const items = [...phone.blocked].map(({ lid, shownJid, username }) =>
      node('item', { jid: lid, pn_jid: shownJid, username })
    )
    return [node('list', {}, items)]
  }
}

/** Pictures of people and groups. Only their identifiers are real. */
export function pictureService(directory: Directory): Service {
  return (request, { phone }) => {
    const { target, type } = request.attrs
    const group = target && isGroup(target) ? directory.findGroup(target) : undefined
    const person = target && !group ? directory.findPhone(target) : phone
    const owner = group ?? person
    if (!owner) throw new ServiceError(404, 'item-not-found')
    if (type === 'get') {
      const { picture } = owner
      const isHidden = person !== phone && person?.privacy.get('profile') === 'none'
      if (isHidden && !group) throw new ServiceError(401, 'not-authorized')
      if (!picture) throw new ServiceError(404, 'item-not-found')
      return [node('picture', { id: picture, url: `https://pps.whatsapp.net/${picture}` })]
    }
    if (group && !group.admins.has(phone)) throw new ServiceError(403, 'forbidden')
    const image = bytesOf(findChild(request, 'picture'))
    if (image && image[0] !== 0xff) throw new ServiceError(406, 'not-acceptable')
    owner.changePicture(image !== undefined, phone)
    return owner.picture ? [node('picture', { id: owner.picture })] : undefined
  }
}

export function businessService(directory: Directory): Service {
  return request => {
    const asked = findChild(findChild(request, 'business_profile'), 'profile')
    const jid = asked?.attrs.jid ?? ''
    const business = directory.findPhone(jid)?.business
    return [node('business_profile', {}, business && [describeBusiness(jid, business)])]
  }
}

function describeBusiness(jid: string, business: MockBusiness): BinaryNode {
  const { address, description, email, websites = [], categories = [], hours } = business
  return node('profile', { jid }, [
    ...Object.entries({ address, description, email })
      .filter(([, text]) => text !== undefined)
      .map(([tag, text]) => node(tag, {}, text)),
    ...websites.map(website => node('website', {}, website)),
    node(
      'categories',
      {},
      categories.map((name, index) => node('category', { id: String(index) }, name))
    ),
    ...(hours ? [describeHours(hours)] : [])
  ])
}

function describeHours({ timeZone, days }: NonNullable<MockBusiness['hours']>): BinaryNode {
  const list = days.map(({ day, opens, closes }) =>
    node('business_hours_config', {
      day_of_week: day,
      mode: 'specific_hours',
      open_time: String(opens),
      close_time: String(closes)
    })
  )
  return node('business_hours', { timezone: timeZone }, list)
}

/** Changes the description of an account, which is asked for with GraphQL. */
export function updateAbout(phone: MockPhone, { text }: { text?: string | null }): object {
  phone.setAbout(text ?? '')
  return { xwa2_update_text_status: { result: 'SUCCESS' } }
}
