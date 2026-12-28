import { randomUUID } from 'node:crypto'
import { deviceOf, isLid, toUserJid } from '../binary/jid.ts'
import {
  bytesOf,
  childrenOf,
  filterChildren,
  findChild,
  node,
  textOf,
  type BinaryNode,
  type NodeContent
} from '../binary/node.ts'
import { uint32 } from '../bytes.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { VerifiedNameCertificate, VerifiedNameDetails, encode } from '../proto/index.ts'
import { keyNodes, parseBundle } from '../session/prekeys.ts'
import type { PreKeyBundle } from '../signal/session.ts'
import type { LinkedDevice } from './device.ts'
import type { MockPhone } from './phone.ts'
import type { Directory } from './switchboard.ts'

/** Who sends a query. Without a device, it is the phone. */
export interface Requester {
  phone: MockPhone
  device?: LinkedDevice
}

export type Service = (request: BinaryNode, requester: Requester) => NodeContent

export class ServiceError extends Error {
  readonly status: number

  constructor(status: number, text: string) {
    super(text)
    this.status = status
  }
}

/** One-time keys: clients leave theirs and take those of others. */
export function keyService(directory: Directory): Service {
  return (request, { device }) => {
    if (findChild(request, 'count')) {
      return [node('count', { value: String(device?.preKeys.length ?? 0) })]
    }
    const wanted = findChild(request, 'key')
    if (wanted) {
      // Everybody has a private identifier here, and then WhatsApp does not accept the number.
      if (childrenOf(wanted).some(({ attrs }) => !isLid(attrs.jid!))) {
        throw new ServiceError(400, 'bad-request')
      }
      const users = childrenOf(wanted).map(({ attrs }) => {
        const bundle = findBundle(directory, attrs.jid!)
        return node('user', { jid: attrs.jid }, bundle ? describeKeys(bundle) : notFound())
      })
      return [node('list', {}, users)]
    }
    if (!device) return undefined
    for (const key of childrenOf(findChild(request, 'list'))) {
      device.preKeys.push({
        id: bytesOf(findChild(key, 'id'))!.readUIntBE(0, 3),
        publicKey: Buffer.from(bytesOf(findChild(key, 'value'))!)
      })
    }
    const uploaded = parseBundle(request)
    if (uploaded) {
      device.keys.signedPreKey = {
        id: uploaded.signedPreKey.id,
        publicKey: Buffer.from(uploaded.signedPreKey.publicKey),
        signature: Buffer.from(uploaded.signedPreKey.signature)
      }
    }
    return undefined
  }
}

function findBundle(directory: Directory, jid: string): PreKeyBundle | undefined {
  const phone = directory.findPhone(jid)
  const id = deviceOf(jid)
  return id === 0 ? phone?.takeBundle() : phone?.devices.get(id)?.takeBundle()
}

function describeKeys(bundle: PreKeyBundle): BinaryNode[] {
  return [node('registration', {}, uint32(bundle.registrationId)), ...keyNodes(bundle)]
}

function notFound(): BinaryNode[] {
  return [node('error', { code: '404', text: 'item-not-found' })]
}

/** What is known about each user: devices, identifiers, whether the number has WhatsApp. */
export function usyncService(directory: Directory): Service {
  return request => {
    const usync = findChild(request, 'usync')!
    const protocols = childrenOf(findChild(usync, 'query'))
    const users = filterChildren(findChild(usync, 'list'), 'user').map(user => {
      const contact = textOf(findChild(user, 'contact'))
      const jid = user.attrs.jid ?? contact ?? ''
      const phone = directory.findPhone(jid)
      const answers = protocols
        .map(({ tag }) => describe(tag, jid, phone, contact))
        .filter(answer => answer !== undefined)
      return contact && phone
        ? node('user', { jid: phone.lid, pn_jid: phone.jid }, answers)
        : node('user', { jid: toUserJid(jid) }, answers)
    })
    return [node('usync', usync.attrs, [node('result'), node('list', {}, users)])]
  }
}

function describe(
  protocol: string,
  jid: string,
  phone: MockPhone | undefined,
  asked: string | undefined
): BinaryNode | undefined {
  switch (protocol) {
    case 'devices':
      return node('devices', {}, phone && [deviceList(phone)])
    case 'lid':
      return node('lid', { val: isLid(jid) ? undefined : phone?.lid })
    case 'contact':
      return node('contact', { type: phone ? 'in' : 'out' }, asked)
    case 'status':
      return phone && describeAbout(phone)
    case 'picture':
      return phone?.picture ? node('picture', { id: phone.picture }) : undefined
    case 'business':
      return phone?.business && describeCertificate(phone.business.name)
    case 'username':
      return node('username', {}, phone?.username)
    default:
      return undefined
  }
}

function describeAbout({ about, privacy }: MockPhone): BinaryNode {
  return privacy.get('status') === 'none'
    ? node('status', { code: '401' })
    : node('status', {}, about)
}

function describeCertificate(verifiedName: string): BinaryNode {
  const details = encode(VerifiedNameDetails, { verifiedName })
  return node('business', {}, [
    node('verified_name', {}, encode(VerifiedNameCertificate, { details }))
  ])
}

/** Tokens that people give to those they talk to. */
export function tokenService(directory: Directory): Service {
  return (request, { phone, device }) => {
    for (const { attrs } of childrenOf(findChild(request, 'tokens'))) {
      const receiver = directory.findPhone(attrs.jid ?? '')
      if (!receiver) throw new ServiceError(404, 'item-not-found')
      const token = node('token', { type: attrs.type, t: attrs.t }, randomBytes(16))
      const { lid, shownJid } = phone
      const from = shownJid ?? lid
      const attributes = { id: randomUUID(), type: 'privacy_token', from, sender_lid: lid }
      const notice = node('notification', attributes, [node('tokens', {}, [token])])
      for (const endpoint of [receiver, ...receiver.devices.values()]) {
        if (endpoint !== device) endpoint.deliver(notice)
      }
    }
    return undefined
  }
}

function deviceList(phone: MockPhone): BinaryNode {
  const devices = [0, ...phone.devices.keys()].map(id => node('device', { id: String(id) }))
  return node('device-list', {}, devices)
}
