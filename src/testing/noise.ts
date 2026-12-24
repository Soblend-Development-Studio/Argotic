import {
  agree,
  generateDhKeyPair,
  generateSigningKeyPair,
  importPublicKey,
  signXeddsa,
  type DhKeyPair,
  type SigningKeyPair
} from '../crypto/keys.ts'
import {
  CertChain,
  ClientPayload,
  HandshakeMessage,
  NoiseCertificateDetails,
  decode,
  encode,
  type proto
} from '../proto/index.ts'
import type { Ciphers } from '../transport/handshake.ts'
import { NoiseHandshake } from '../transport/noise.ts'

const YEAR_SECONDS = 365 * 24 * 3600

export interface ServerIdentity {
  /** What clients must trust instead of WhatsApp's own root key. */
  rootKey: Buffer
  staticKey: DhKeyPair
  certificate: Buffer
}

export interface Validity {
  notBefore: number
  notAfter: number
}

/** Creates a root key, the key of a server and the chain of certificates that joins them. */
export function createServerIdentity(validity?: Validity): ServerIdentity {
  const root = generateSigningKeyPair()
  const intermediate = generateSigningKeyPair()
  const staticKey = generateDhKeyPair()
  const now = Math.floor(Date.now() / 1000)
  const period = validity ?? { notBefore: now - YEAR_SECONDS, notAfter: now + YEAR_SECONDS }
  const certificate = encode(CertChain, {
    leaf: issue(intermediate, { serial: 2, issuerSerial: 1, key: staticKey.publicKey, ...period }),
    intermediate: issue(root, {
      serial: 1,
      issuerSerial: 0,
      key: intermediate.publicKey,
      ...period
    })
  })
  return { rootKey: root.publicKey, staticKey, certificate }
}

function issue(
  issuer: SigningKeyPair,
  fields: proto.CertChain.NoiseCertificate.Details
): proto.CertChain.NoiseCertificate {
  const details = encode(NoiseCertificateDetails, fields)
  return { details, signature: signXeddsa(issuer, details) }
}

/** A client that has proved who it is. */
export interface Login {
  staticKey: Buffer
  payload: proto.ClientPayload
  ciphers: Ciphers
}

/** Server side of the Noise handshake. */
export class ServerHandshake {
  private readonly identity: ServerIdentity
  private readonly prologue: Buffer
  private readonly ephemeral = generateDhKeyPair()
  private noise!: NoiseHandshake

  constructor(identity: ServerIdentity, prologue: Buffer) {
    this.identity = identity
    this.prologue = prologue
  }

  /** Answers the first message. If the client knew the key of the server, nothing else is needed. */
  respond(message: Buffer): { response: Buffer; login?: Login } {
    const {
      ephemeral,
      static: sealedStatic,
      payload
    } = decode(HandshakeMessage, message).clientHello!
    if (!sealedStatic || !payload) return { response: this.introduce('XX', ephemeral!) }
    try {
      return this.resume(ephemeral!, sealedStatic, payload)
    } catch {
      // The client knew another key.
      return { response: this.introduce('XXfallback', ephemeral!) }
    }
  }

  finish(message: Buffer): Login {
    const { noise } = this
    const { clientFinish } = decode(HandshakeMessage, message)
    const staticKey = noise.decrypt(clientFinish!.static!)
    noise.mixKey(agree(this.ephemeral.handle, importPublicKey(staticKey)))
    return this.logIn(staticKey, noise.decrypt(clientFinish!.payload!))
  }

  private introduce(pattern: 'XX' | 'XXfallback', clientEphemeral: Uint8Array): Buffer {
    const { ephemeral, identity } = this
    const noise = new NoiseHandshake(pattern, this.prologue)
    const clientKey = importPublicKey(clientEphemeral)
    noise.mixHash(clientEphemeral)
    noise.mixHash(ephemeral.publicKey)
    noise.mixKey(agree(ephemeral.handle, clientKey))
    const sealedStatic = noise.encrypt(identity.staticKey.publicKey)
    noise.mixKey(agree(identity.staticKey.handle, clientKey))
    const payload = noise.encrypt(identity.certificate)
    this.noise = noise
    return encode(HandshakeMessage, {
      serverHello: { ephemeral: ephemeral.publicKey, static: sealedStatic, payload }
    })
  }

  private resume(
    clientEphemeral: Uint8Array,
    sealedStatic: Uint8Array,
    sealedPayload: Uint8Array
  ): { response: Buffer; login: Login } {
    const { ephemeral } = this
    const { publicKey, handle } = this.identity.staticKey
    const noise = new NoiseHandshake('IK', this.prologue)
    noise.mixHash(publicKey)
    noise.mixHash(clientEphemeral)
    noise.mixKey(agree(handle, importPublicKey(clientEphemeral)))
    const staticKey = noise.decrypt(sealedStatic)
    noise.mixKey(agree(handle, importPublicKey(staticKey)))
    const clientPayload = noise.decrypt(sealedPayload)
    noise.mixHash(ephemeral.publicKey)
    noise.mixKey(agree(ephemeral.handle, importPublicKey(clientEphemeral)))
    noise.mixKey(agree(ephemeral.handle, importPublicKey(staticKey)))
    // The client already saw the certificate.
    const payload = noise.encrypt(Buffer.alloc(0))
    this.noise = noise
    const response = encode(HandshakeMessage, {
      serverHello: { ephemeral: ephemeral.publicKey, payload }
    })
    return { response, login: this.logIn(staticKey, clientPayload) }
  }

  private logIn(staticKey: Buffer, payload: Buffer): Login {
    const [incoming, outgoing] = this.noise.split()
    return { staticKey, payload: decode(ClientPayload, payload), ciphers: { incoming, outgoing } }
  }
}
