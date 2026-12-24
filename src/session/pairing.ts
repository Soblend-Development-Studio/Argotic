import { createHmac, pbkdf2 } from 'node:crypto'
import { promisify } from 'node:util'
import { SERVER_JID } from '../binary/jid.ts'
import { bytesOf, childrenOf, findChild, node, textOf, type BinaryNode } from '../binary/node.ts'
import {
  agree,
  generateDhKeyPair,
  importPublicKey,
  signXeddsa,
  verifyXeddsa,
  type DhKeyPair
} from '../crypto/keys.ts'
import { aesCtr, aesGcmEncrypt, equalBytes, hkdfSha256, randomBytes } from '../crypto/primitives.ts'
import { ArgoticError } from '../errors.ts'
import {
  AdvDeviceIdentity,
  AdvSignedDeviceIdentity,
  AdvSignedDeviceIdentityHmac,
  decode,
  encode
} from '../proto/index.ts'
import type { Account, Credentials } from './credentials.ts'
import { browserClientType, browserLabel, type DeviceDescription } from './login.ts'
import type { Query } from './queries.ts'

const deriveKey = promisify(pbkdf2)

const HOSTED = 1
const ACCOUNT_SIGNATURE_PREFIX = Buffer.from([6, 0])
const DEVICE_SIGNATURE_PREFIX = Buffer.from([6, 1])
const HOSTED_SIGNATURE_PREFIX = Buffer.from([6, 5])

const FIRST_QR_MS = 60_000
const NEXT_QR_MS = 20_000

const CODE_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTVWXYZ'
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{8}$`)
const CODE_ITERATIONS = 2 << 16

export interface QrCode {
  /** Text to show as a QR code. */
  text: string
  /** How long the phone accepts it. */
  validForMs: number
}

export interface PairingHost {
  readonly credentials: Credentials
  readonly device: DeviceDescription
  /** Sends the stanza once everything written until now is stored. */
  send(target: BinaryNode): void
  query(query: Query): Promise<BinaryNode>
  onQr(code: QrCode): void
  onPaired(account: Account): void
  onFailed(error: ArgoticError): void
}

interface CodePairing {
  jid: string
  code: string
  ephemeral: DhKeyPair
  ref: Buffer
}

/** Links a new device to an account, with a QR code or with a code typed on the phone. */
export class Pairing {
  private readonly host: PairingHost
  private qrTimer: NodeJS.Timeout | undefined
  private codePairing: CodePairing | undefined

  constructor(host: PairingHost) {
    this.host = host
  }

  stop(): void {
    clearTimeout(this.qrTimer)
    this.codePairing = undefined
  }

  /** The server offers references that turn into QR codes, each one valid for a while. */
  offer(stanza: BinaryNode): void {
    this.host.send(node('iq', { to: SERVER_JID, id: stanza.attrs.id, type: 'result' }))
    const refs = childrenOf(findChild(stanza, 'pair-device')).map(ref => textOf(ref)!)
    this.showNext(refs, FIRST_QR_MS)
  }

  private showNext(refs: string[], validForMs: number): void {
    const [ref, ...rest] = refs
    if (ref === undefined) {
      // Somebody may be typing the other kind of code, which lasts as long as the connection.
      if (!this.codePairing) {
        this.host.onFailed(
          new ArgoticError('PAIRING_FAILED', 'Nobody scanned the QR code before it expired')
        )
      }
      return
    }
    const { noiseKey, identity, advSecret } = this.host.credentials
    const fields = [
      ref,
      noiseKey.publicKey.toString('base64'),
      identity.key.publicKey.toString('base64'),
      advSecret.toString('base64'),
      browserClientType(this.host.device.browser)
    ]
    const text = `https://wa.me/settings/linked_devices#${fields.join(',')}`
    this.host.onQr({ text, validForMs })
    this.qrTimer = setTimeout(() => this.showNext(rest, NEXT_QR_MS), validForMs)
  }

  /** The phone accepted. Checks its proof and signs ours. */
  complete(stanza: BinaryNode): void {
    const success = findChild(stanza, 'pair-success')
    const { id } = stanza.attrs
    try {
      const { account, response } = this.signIdentity(success)
      this.host.onPaired(account)
      this.host.send(node('iq', { to: SERVER_JID, id, type: 'result' }, [response]))
    } catch (cause) {
      const error =
        cause instanceof PairingRejection
          ? cause
          : new PairingRejection(500, 'internal-error', 'The phone sent an unreadable proof', cause)
      this.host.send(
        node('iq', { to: SERVER_JID, id, type: 'error' }, [
          node('error', { code: String(error.status), text: error.text })
        ])
      )
      this.host.onFailed(error)
    }
  }

  private signIdentity(success: BinaryNode | undefined): {
    account: Account
    response: BinaryNode
  } {
    const { advSecret, identity } = this.host.credentials
    const sealed = decode(
      AdvSignedDeviceIdentityHmac,
      bytesOf(findChild(success, 'device-identity'))!
    )
    const details = sealed.details!
    const hmac = createHmac('sha256', advSecret)
    if (sealed.accountType === HOSTED) hmac.update(HOSTED_SIGNATURE_PREFIX)
    if (!equalBytes(hmac.update(details).digest(), sealed.hmac!)) {
      throw new PairingRejection(401, 'hmac-mismatch', 'The proof of the phone has a wrong HMAC')
    }

    const signed = decode(AdvSignedDeviceIdentity, details)
    const { deviceType, keyIndex } = decode(AdvDeviceIdentity, signed.details!)
    const prefix = deviceType === HOSTED ? HOSTED_SIGNATURE_PREFIX : ACCOUNT_SIGNATURE_PREFIX
    const { publicKey } = identity.key
    const covered = Buffer.concat([prefix, signed.details!, publicKey])
    if (!verifyXeddsa(signed.accountSignatureKey!, covered, signed.accountSignature!)) {
      throw new PairingRejection(401, 'signature-mismatch', 'The phone did not sign this device')
    }
    signed.deviceSignature = signXeddsa(
      identity.key,
      Buffer.concat([
        DEVICE_SIGNATURE_PREFIX,
        signed.details!,
        publicKey,
        signed.accountSignatureKey!
      ])
    )

    const device = findChild(success, 'device')!.attrs
    const account: Account = {
      jid: device.jid!,
      lid: device.lid,
      deviceIdentity: encode(AdvSignedDeviceIdentity, signed),
      platform: findChild(success, 'platform')?.attrs.name,
      businessName: findChild(success, 'biz')?.attrs.name
    }
    const response = node('pair-device-sign', {}, [
      node(
        'device-identity',
        { 'key-index': String(keyIndex ?? 0) },
        encode(AdvSignedDeviceIdentity, { ...signed, accountSignatureKey: undefined })
      )
    ])
    return { account, response }
  }

  /** Asks for a code of eight characters to type on the phone that owns `jid`. */
  async requestCode(jid: string, code = randomCode()): Promise<string> {
    const { credentials, device } = this.host
    if (!CODE_PATTERN.test(code)) {
      throw new ArgoticError(
        'INVALID_ARGUMENT',
        `A pairing code has 8 characters, all of them from ${CODE_ALPHABET}`
      )
    }
    const ephemeral = generateDhKeyPair()
    const salt = randomBytes(32)
    const iv = randomBytes(16)
    const wrapped = aesCtr(await stretch(code, salt), iv, ephemeral.publicKey)
    const response = await this.host.query({
      xmlns: 'md',
      type: 'set',
      content: [
        node(
          'link_code_companion_reg',
          { jid, stage: 'companion_hello', should_show_push_notification: 'true' },
          [
            node(
              'link_code_pairing_wrapped_companion_ephemeral_pub',
              {},
              Buffer.concat([salt, iv, wrapped])
            ),
            node('companion_server_auth_key_pub', {}, credentials.noiseKey.publicKey),
            node('companion_platform_id', {}, browserClientType(device.browser)),
            node('companion_platform_display', {}, `${browserLabel(device.browser)} (Windows)`),
            node('link_code_pairing_nonce', {}, Buffer.from([0]))
          ]
        )
      ]
    })
    const ref = bytesOf(
      findChild(findChild(response, 'link_code_companion_reg'), 'link_code_pairing_ref')
    )
    if (!ref) throw new ArgoticError('PAIRING_FAILED', 'The server did not accept the code')
    this.codePairing = { jid, code, ephemeral, ref: Buffer.from(ref) }
    return `${code.slice(0, 4)}-${code.slice(4)}`
  }

  /**
   * The code was typed on the phone. Agrees on the secret that will authenticate its proof, which
   * then arrives as if a QR code had been scanned.
   */
  async acceptCode(notification: BinaryNode): Promise<void> {
    const registration = findChild(notification, 'link_code_companion_reg')
    const { codePairing, host } = this
    const ref = bytesOf(findChild(registration, 'link_code_pairing_ref'))
    if (!codePairing || !ref || !equalBytes(ref, codePairing.ref)) return
    if (registration?.attrs.stage === 'refresh_code') {
      this.codePairing = undefined
      host.onFailed(new ArgoticError('PAIRING_FAILED', 'The pairing code expired'))
      return
    }
    const wrapped = bytesOf(
      findChild(registration, 'link_code_pairing_wrapped_primary_ephemeral_pub')
    )
    const primaryIdentity = bytesOf(findChild(registration, 'primary_identity_pub'))
    if (wrapped?.length !== 80 || primaryIdentity?.length !== 32) {
      throw new ArgoticError('PAIRING_FAILED', 'The phone sent an incomplete answer to the code')
    }

    const { credentials } = host
    const { key } = credentials.identity
    const codeKey = await stretch(codePairing.code, wrapped.subarray(0, 32))
    const primaryEphemeral = aesCtr(codeKey, wrapped.subarray(32, 48), wrapped.subarray(48))
    const shared = agree(codePairing.ephemeral.handle, importPublicKey(primaryEphemeral))
    const salt = randomBytes(32)
    const nonce = randomBytes(12)
    const random = randomBytes(32)
    const bundle = aesGcmEncrypt(
      hkdfSha256(shared, 32, 'link_code_pairing_key_bundle_encryption_key', salt),
      nonce,
      Buffer.concat([key.publicKey, primaryIdentity, random])
    )
    credentials.advSecret = hkdfSha256(
      Buffer.concat([shared, agree(key.handle, importPublicKey(primaryIdentity)), random]),
      32,
      'adv_secret'
    )
    await host.query({
      xmlns: 'md',
      type: 'set',
      content: [
        node('link_code_companion_reg', { jid: codePairing.jid, stage: 'companion_finish' }, [
          node('link_code_pairing_wrapped_key_bundle', {}, Buffer.concat([salt, nonce, bundle])),
          node('companion_identity_public', {}, key.publicKey),
          node('link_code_pairing_ref', {}, codePairing.ref)
        ])
      ]
    })
  }
}

class PairingRejection extends ArgoticError {
  readonly status: number
  readonly text: string

  constructor(status: number, text: string, message: string, cause?: unknown) {
    super('PAIRING_FAILED', message, { cause })
    this.status = status
    this.text = text
  }
}

function randomCode(): string {
  return [...randomBytes(8)].map(byte => CODE_ALPHABET[byte & 31]).join('')
}

function stretch(code: string, salt: Uint8Array): Promise<Buffer> {
  return deriveKey(code, salt, CODE_ITERATIONS, 32, 'sha256')
}
