import { once } from 'node:events'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  GROUP_SERVER_JID,
  SERVER_JID,
  Server,
  formatJid,
  toJid,
  userOf,
  withDevice
} from '../binary/jid.ts'
import { findChild, node, type BinaryNode, type NodeContent } from '../binary/node.ts'
import { asBuffer } from '../bytes.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import type { RemoteFile } from '../media/file.ts'
import type { Query } from '../session/queries.ts'
import {
  blocklistService,
  businessService,
  defaultTimerService,
  pictureService,
  privacyService
} from './account-service.ts'
import { mexService, newsletterService } from './channel-service.ts'
import { MockChannel } from './channel.ts'
import { ServerConnection, type ServerConnectionHandler } from './connection.ts'
import { LinkedDevice } from './device.ts'
import { createServerIdentity, type ServerIdentity } from './noise.ts'
import { groupService } from './group-service.ts'
import { MockGroup, type MockGroupOptions } from './group.ts'
import { CodeEntry, isDeviceSignatureValid, parseQr, signDevice } from './pairing.ts'
import { MockPhone } from './phone.ts'
import { ServiceError, keyService, usyncService, type Requester, type Service } from './services.ts'
import { stateService } from './state-vault.ts'
import { MockStorage } from './storage.ts'
import { Switchboard } from './switchboard.ts'

const QR_REFERENCES = 6
const OFFLINE_BATCH = 100
const FIRST_LID = 100_000_000_000_000
const FIRST_GROUP = 120_363_000_000_000_000n
const FIRST_CHANNEL = 120_363_100_000_000_000n

/** A client that is connected but does not belong to anybody yet. */
interface Newcomer {
  connection: ServerConnection
  refs: string[]
  codeEntry?: CodeEntry
  /** Continues the pairing with the answer of the client. */
  onAnswer?: (answer: BinaryNode) => void
  onCodeFinish?: (finish: BinaryNode) => void
}

/** A WhatsApp server that lives in this process, to test bots without a real account. */
export class MockServer {
  /** What clients have to repeat when they come back. */
  private readonly edgeRoute = randomBytes(6)
  private readonly identity: ServerIdentity = createServerIdentity()
  private readonly http: HttpServer = createServer()
  private readonly phones = new Map<string, MockPhone>()
  private readonly groups = new Map<string, MockGroup>()
  private readonly channels = new Map<string, MockChannel>()
  private readonly storage = new MockStorage()
  private readonly switchboard = new Switchboard(this)
  private readonly connections = new Set<ServerConnection>()
  private readonly newcomers = new Map<ServerConnection, Newcomer>()
  private readonly requesters = new Map<ServerConnection, Required<Requester>>()
  private readonly services = new Map<string, Service>()
  private stanzaCount = 0
  private channelCount = 0

  private constructor() {
    const handler: ServerConnectionHandler = {
      onLogin: connection => this.welcome(connection),
      onNode: (connection, stanza) => this.receive(connection, stanza),
      onClose: connection => this.forget(connection)
    }
    this.http.on('upgrade', (request, stream) => {
      this.connections.add(new ServerConnection(request, stream, this.identity, handler))
    })
    this.http.on('request', (request, response) => {
      this.storage.serve(request, response).catch(() => response.destroy())
    })
    this.services.set('encrypt', keyService(this))
    this.services.set('usync', usyncService(this))
    this.services.set('privacy', privacyService(this))
    this.services.set('disappearing_mode', defaultTimerService)
    this.services.set('blocklist', blocklistService(this))
    this.services.set('w:profile:picture', pictureService(this))
    this.services.set('w:biz', businessService(this))
    this.services.set('w:g2', groupService(this))
    this.services.set('w:mex', mexService(this))
    this.services.set('newsletter', newsletterService(this))
    this.services.set('w:m', () => [this.storage.describe(this.host)])
    this.services.set(
      'w:sync:app:state',
      stateService(this.storage, (phone, author, collection) => {
        const notice = this.notification('server_sync', SERVER_JID, [collection])
        for (const endpoint of [phone, ...phone.devices.values()]) {
          if (endpoint !== author) endpoint.deliver(notice)
        }
      })
    )
    this.services.set('md', (request, { phone, device }) => {
      if (device && findChild(request, 'remove-companion-device')) {
        queueMicrotask(() => this.removeDevice(phone, device))
      }
      return undefined
    })
    this.services.set('passive', (request, { device }) => {
      if (device && findChild(request, 'active')) queueMicrotask(() => this.activate(device))
      return undefined
    })
  }

  static async start(): Promise<MockServer> {
    const server = new MockServer()
    server.http.listen(0, '127.0.0.1')
    await once(server.http, 'listening')
    return server
  }

  get url(): string {
    return `ws://${this.host}/ws/chat`
  }

  private get host(): string {
    return `127.0.0.1:${(this.http.address() as AddressInfo).port}`
  }

  /** Key that a client must trust to talk to this server. */
  get rootKey(): Buffer {
    return this.identity.rootKey
  }

  /** Closes every connection and stops listening. */
  async stop(): Promise<void> {
    this.disconnectAll()
    this.http.close()
    this.http.closeAllConnections()
    await once(this.http, 'close')
  }

  /** Cuts every connection, as if the network went down for a moment. */
  disconnectAll(): void {
    for (const connection of this.connections) connection.destroy()
  }

  /** The phone with this number. It is created the first time. */
  phone(number: string, options: { name?: string; username?: string } = {}): MockPhone {
    const user = userOf(toJid(number))
    const existing = this.phones.get(user)
    if (existing) return existing
    const lid = String(FIRST_LID + this.phones.size)
    const { name = user, username } = options
    const phone = new MockPhone({ number: user, lid, name, username }, this)
    this.phones.set(user, phone)
    this.phones.set(lid, phone)
    return phone
  }

  /** @internal */
  findPhone(jid: string): MockPhone | undefined {
    return this.phones.get(userOf(jid).replace(/^\+/, ''))
  }

  /** Creates a group. Its first member is the owner. */
  group(subject: string, members: Iterable<MockPhone>, options?: MockGroupOptions): MockGroup {
    const jid = `${FIRST_GROUP + BigInt(this.groups.size)}${GROUP_SERVER_JID}`
    const group = new MockGroup(this, jid, subject, members, options)
    this.groups.set(jid, group)
    return group
  }

  /** @internal */
  get allGroups(): Iterable<MockGroup> {
    return this.groups.values()
  }

  /** @internal */
  notifyGroup(
    { jid, addressing }: MockGroup,
    people: Iterable<MockPhone>,
    author: MockPhone | undefined,
    changes: BinaryNode[]
  ): void {
    const { attrs, ...notice } = this.notification('w:gp2', jid, changes)
    const byLid = addressing === 'lid'
    const attributes = {
      ...attrs,
      addressing_mode: addressing,
      participant: byLid ? author?.lid : author?.jid,
      participant_pn: byLid ? author?.shownJid : undefined,
      participant_lid: byLid ? undefined : author?.lid,
      participant_username: author?.username,
      notify: author?.name
    }
    tell(people, { ...notice, attrs: attributes })
  }

  /** @internal */
  notifyPicture(owner: MockGroup | MockPhone, author: MockPhone): void {
    const { picture: id } = owner
    const jid = owner instanceof MockGroup ? owner.jid : addressOf(owner)
    const change = node(id ? 'set' : 'delete', { jid, author: author.lid, id })
    const people = owner instanceof MockGroup ? owner.members : this.othersThan(owner)
    tell(people, this.notification('picture', jid, [change]))
  }

  /** @internal */
  notifyAbout(phone: MockPhone): void {
    const change = node('set', {}, phone.about)
    tell(this.othersThan(phone), this.notification('status', addressOf(phone), [change]))
  }

  /** Deletes the files of the messages, as WhatsApp does after some weeks. Phones keep theirs. */
  expireFiles(): void {
    this.storage.expire()
  }

  /** @internal */
  restoreFile(directPath: string): string | undefined {
    return this.storage.restore(directPath)
  }

  /** @internal */
  keepFile(kind: RemoteFile['kind'], contents: Buffer): RemoteFile {
    return this.storage.deposit(kind, contents)
  }

  /** @internal */
  notifyReupload(phone: MockPhone, messageId: string, answer: BinaryNode[]): void {
    const { attrs, ...notice } = this.notification('mediaretry', phone.jid, answer)
    tell([phone], { ...notice, attrs: { ...attrs, id: messageId } })
  }

  /** @internal */
  findGroup(jid: string): MockGroup | undefined {
    return this.groups.get(jid)
  }

  /** Creates a channel. Its owner publishes in it with `send`, like in any other chat. */
  channel(name: string, owner: MockPhone, options?: { description?: string }): MockChannel {
    const jid = formatJid(String(FIRST_CHANNEL + BigInt(++this.channelCount)), Server.Newsletter)
    const invite = randomBytes(12).toString('hex')
    const channel = new MockChannel(owner, { jid, name, invite, ...options })
    this.channels.set(jid, channel)
    return channel
  }

  /** @internal */
  get allChannels(): Iterable<MockChannel> {
    return this.channels.values()
  }

  /** @internal */
  findChannel(jid: string): MockChannel | undefined {
    return this.channels.get(jid)
  }

  /** @internal */
  removeChannel({ jid }: MockChannel): void {
    this.channels.delete(jid)
  }

  /** @internal */
  notifyMex(phone: MockPhone, operation: string, data: object): void {
    const update = node('update', { op_name: operation }, JSON.stringify({ data }))
    tell([phone], this.notification('mex', SERVER_JID, [update]))
  }

  /** @internal */
  link(phone: MockPhone, qr: string): Promise<void> {
    const { ref, identityKey, advSecret } = parseQr(qr)
    const newcomer = [...this.newcomers.values()].find(({ refs }) => refs.includes(ref))
    if (!newcomer) throw new ArgoticError('PAIRING_FAILED', 'No client is showing this QR code')
    return this.pair(phone, newcomer, identityKey, advSecret)
  }

  /** @internal */
  async linkWithCode(phone: MockPhone, code: string): Promise<void> {
    const newcomer = [...this.newcomers.values()].find(
      ({ codeEntry }) => codeEntry?.jid === phone.jid
    )
    if (!newcomer?.codeEntry) {
      throw new ArgoticError('PAIRING_FAILED', 'No client asked for a code for this number')
    }
    const { codeEntry, connection } = newcomer
    const { identity } = phone.credentials
    const typed = code.replace('-', '')
    const answer = codeEntry.answer(typed, identity.key.publicKey)
    const finish = await new Promise<BinaryNode>(resolve => {
      newcomer.onCodeFinish = resolve
      connection.send(this.notification('link_code_companion_reg', SERVER_JID, [answer]))
    })
    const advSecret = codeEntry.finish(typed, finish, identity.key)
    const { eIdent } = connection.clientPayload.devicePairingData!
    await this.pair(phone, newcomer, asBuffer(eIdent!), advSecret)
  }

  /** @internal */
  unlink(phone: MockPhone): void {
    for (const device of phone.devices.values()) this.removeDevice(phone, device)
  }

  /** @internal */
  route(stanza: BinaryNode, phone: MockPhone): BinaryNode | undefined {
    return this.switchboard.route(stanza, phone, phone)
  }

  /**
   * Answers a query of a phone.
   * @internal
   */
  answer({ xmlns, type, to = SERVER_JID, target, content }: Query, phone: MockPhone): BinaryNode {
    const request = node('iq', { xmlns, type, to, target, id: this.nextId() }, content)
    try {
      return node('iq', { type: 'result', from: to }, this.serve(request, { phone }))
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      throw new QueryError(error.status, error.message)
    }
  }

  /** @internal */
  nextId(): string {
    return `${process.pid}.${++this.stanzaCount}`
  }

  /** @internal */
  notification(type: string, from: string, content: BinaryNode[]): BinaryNode {
    const t = String(Math.floor(Date.now() / 1000))
    return node('notification', { id: this.nextId(), type, from, t }, content)
  }

  private welcome(connection: ServerConnection): void {
    const { devicePairingData, username, device: id } = connection.clientPayload
    if (devicePairingData) {
      const refs = Array.from(
        { length: QR_REFERENCES },
        () => `2@${randomBytes(48).toString('base64')}`
      )
      this.newcomers.set(connection, { connection, refs })
      connection.send(
        node('iq', { from: SERVER_JID, type: 'set', id: this.nextId(), xmlns: 'md' }, [
          node(
            'pair-device',
            {},
            refs.map(ref => node('ref', {}, ref))
          )
        ])
      )
      return
    }
    const phone = this.phones.get(String(username))
    const device = phone?.devices.get(id ?? 0)
    if (!phone || !device?.noiseKey.equals(connection.clientKey)) {
      connection.send(node('failure', { reason: '401', location: 'frc' }))
      connection.close()
      return
    }
    device.connection?.send(node('stream:error', {}, [node('conflict', { type: 'replaced' })]))
    device.connection?.close()
    device.connect(connection)
    this.requesters.set(connection, { phone, device })
    connection.send(
      node('success', {
        t: String(Math.floor(Date.now() / 1000)),
        lid: device.lid,
        location: 'frc'
      })
    )
    connection.send(
      node('ib', {}, [node('edge_routing', {}, [node('routing_info', {}, this.edgeRoute)])])
    )
  }

  private receive(connection: ServerConnection, stanza: BinaryNode): void {
    const requester = this.requesters.get(connection)
    if (!requester) {
      this.receiveFromNewcomer(connection, stanza)
      return
    }
    switch (stanza.tag) {
      case 'iq':
        this.answerIq(connection, stanza, requester)
        break
      case 'ack':
        requester.device.acknowledge(stanza)
        break
      case 'ib':
        if (findChild(stanza, 'offline_batch')) this.deliverOffline(requester.device)
        break
      default: {
        if (stanza.tag === 'receipt') requester.device.acknowledge(stanza)
        const answer = this.switchboard.route(stanza, requester.device, requester.phone)
        if (answer) connection.send(answer)
      }
    }
  }

  private receiveFromNewcomer(connection: ServerConnection, stanza: BinaryNode): void {
    const newcomer = this.newcomers.get(connection)
    if (!newcomer || stanza.tag !== 'iq') return
    const { id, type } = stanza.attrs
    if (type === 'result' || type === 'error') {
      if (findChild(stanza, 'pair-device-sign') || type === 'error') newcomer.onAnswer?.(stanza)
      return
    }
    const registration = findChild(stanza, 'link_code_companion_reg')
    let content: BinaryNode[] | undefined
    if (registration?.attrs.stage === 'companion_hello') {
      newcomer.codeEntry = new CodeEntry(registration.attrs.jid!, registration)
      content = [
        node('link_code_companion_reg', { stage: 'companion_hello' }, [
          node('link_code_pairing_ref', {}, newcomer.codeEntry.ref)
        ])
      ]
    } else if (registration?.attrs.stage === 'companion_finish') {
      newcomer.onCodeFinish?.(registration)
    }
    connection.send(node('iq', { from: SERVER_JID, type: 'result', id }, content))
  }

  private async pair(
    phone: MockPhone,
    newcomer: Newcomer,
    identityKey: Buffer,
    advSecret: Buffer
  ): Promise<void> {
    const { connection } = newcomer
    const { eRegid, eSkeyId, eSkeyVal, eSkeySig } = connection.clientPayload.devicePairingData!
    const phoneKey = phone.credentials.identity.key
    const id = Math.max(0, ...phone.devices.keys()) + 1
    const [jid, lid] = [withDevice(phone.jid, id), withDevice(phone.lid, id)]
    const answer = await new Promise<BinaryNode>(resolve => {
      newcomer.onAnswer = resolve
      connection.send(
        node('iq', { from: SERVER_JID, type: 'set', id: this.nextId(), xmlns: 'md' }, [
          node('pair-success', {}, [
            node('device-identity', {}, signDevice(phoneKey, identityKey, advSecret, id)),
            node('device', { jid, lid }),
            node('platform', { name: 'android' })
          ])
        ])
      )
    })
    if (!isDeviceSignatureValid(answer, phoneKey.publicKey, identityKey)) {
      throw new ArgoticError('PAIRING_FAILED', 'The client did not complete the pairing')
    }
    const device = new LinkedDevice(id, jid, lid, connection.clientKey, {
      registrationId: asBuffer(eRegid!).readUInt32BE(),
      identityKey,
      signedPreKey: {
        id: asBuffer(eSkeyId!).readUIntBE(0, 3),
        publicKey: asBuffer(eSkeyVal!),
        signature: asBuffer(eSkeySig!)
      }
    })
    phone.devices.set(id, device)
    this.notifyDevice(phone, device, 'add')
    connection.send(node('stream:error', { code: '515' }))
    connection.close()
    await phone.welcome(device)
  }

  private serve(request: BinaryNode, requester: Requester): NodeContent {
    return this.services.get(request.attrs.xmlns ?? '')?.(request, requester)
  }

  private answerIq(connection: ServerConnection, request: BinaryNode, requester: Requester): void {
    const { id, type } = request.attrs
    if (type !== 'get' && type !== 'set') return
    const answer = { from: request.attrs.to ?? SERVER_JID, id }
    try {
      const content = this.serve(request, requester)
      connection.send(node('iq', { ...answer, type: 'result' }, content))
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      const { status, message } = error
      connection.send(
        node('iq', { ...answer, type: 'error' }, [
          node('error', { code: String(status), text: message })
        ])
      )
    }
  }

  private removeDevice(phone: MockPhone, device: LinkedDevice): void {
    phone.devices.delete(device.id)
    this.notifyDevice(phone, device, 'remove')
    device.connection?.send(
      node('stream:error', { code: '401' }, [node('conflict', { type: 'device_removed' })])
    )
    device.connection?.close()
  }

  /** Whoever writes to somebody has to know which devices they have. */
  private notifyDevice(phone: MockPhone, device: LinkedDevice, change: 'add' | 'remove'): void {
    const jid = phone.username ? device.lid : device.jid
    const { attrs, ...notice } = this.notification('devices', addressOf(phone), [
      node(change, {}, [node('device', { jid })])
    ])
    const stanza = { ...notice, attrs: { ...attrs, lid: phone.lid } }
    for (const person of new Set(this.phones.values())) {
      for (const endpoint of [person, ...person.devices.values()]) endpoint.deliver(stanza)
    }
  }

  /** Live traffic starts here, after whatever arrived while the client was away. */
  private activate(device: LinkedDevice): void {
    const { connection, unacknowledged } = device
    if (unacknowledged.size === 0) {
      device.active = true
      connection?.send(node('ib', { from: SERVER_JID }, [node('offline', { count: '0' })]))
      return
    }
    const count = String(unacknowledged.size)
    connection?.send(node('ib', { from: SERVER_JID }, [node('offline_preview', { count })]))
  }

  private deliverOffline(device: LinkedDevice): void {
    if (device.active) return
    const { connection } = device
    const batch = device.takeOffline(OFFLINE_BATCH)
    for (const stanza of batch) connection?.send(stanza)
    if (batch.length < OFFLINE_BATCH) {
      device.active = true
      const count = String(device.unacknowledged.size)
      connection?.send(node('ib', { from: SERVER_JID }, [node('offline', { count })]))
    }
  }

  private forget(connection: ServerConnection): void {
    this.connections.delete(connection)
    this.newcomers.delete(connection)
    const { device, phone } = this.requesters.get(connection) ?? {}
    this.requesters.delete(connection)
    if (!device || !phone || device.connection !== connection) return
    device.disconnect()
    this.switchboard.disconnect(device, phone)
  }

  /** In the simulator everybody has everybody else as a contact. */
  private othersThan(phone: MockPhone): Set<MockPhone> {
    const everybody = new Set(this.phones.values())
    everybody.delete(phone)
    return everybody
  }
}

/** How the server names somebody when the private identifier is not required. */
function addressOf({ lid, shownJid }: MockPhone): string {
  return shownJid ?? lid
}

/** Delivers a notification to every client of some people. */
function tell(people: Iterable<MockPhone>, notice: BinaryNode): void {
  for (const phone of people) {
    for (const device of phone.devices.values()) device.deliver(notice)
  }
}
