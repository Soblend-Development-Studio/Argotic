import {
  agree,
  generateDhKeyPair,
  importPublicKey,
  verifyXeddsa,
  type DhKeyPair
} from '../crypto/keys.ts'
import { equalBytes } from '../crypto/primitives.ts'
import { DICTIONARY_VERSION } from '../binary/tokens.ts'
import { ArgoticError } from '../errors.ts'
import {
  CertChain,
  HandshakeMessage,
  NoiseCertificateDetails,
  decode,
  encode,
  type proto
} from '../proto/index.ts'
import { NoiseHandshake, type FrameCipher } from './noise.ts'

/** Sent once, before the first frame. */
export const CONNECTION_HEADER = Buffer.from([0x57, 0x41, 6, DICTIONARY_VERSION])

/** Sent before the header by those who know their route. */
export const ROUTE_MARK = Buffer.from([0x45, 0x44, 0, 1])

/** Public key that signs the certificates of the chat servers. */
export const WHATSAPP_ROOT_KEY = Buffer.from(
  '142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b',
  'hex'
)

export interface Ciphers {
  outgoing: FrameCipher
  incoming: FrameCipher
}

export interface ClientKeys {
  staticKey: DhKeyPair
  clientPayload: Buffer
  /** Key that signs the certificate of the server. */
  rootKey: Uint8Array
  /** Key that the server had the last time. With it, connecting takes one round trip less. */
  serverKey?: Buffer
}

export interface Agreement {
  /** What the server is still waiting for. Nothing if it was already known. */
  message: Buffer | undefined
  ciphers: Ciphers
  serverKey: Buffer
}

type ServerHello = proto.HandshakeMessage.ServerHello &
  Required<Pick<proto.HandshakeMessage.ServerHello, 'ephemeral' | 'payload'>>

/** Client side of the Noise handshake. */
export class ClientHandshake {
  private readonly keys: ClientKeys
  private readonly ephemeral = generateDhKeyPair()
  private noise: NoiseHandshake

  constructor(keys: ClientKeys) {
    this.keys = keys
    this.noise = new NoiseHandshake(keys.serverKey ? 'IK' : 'XX', CONNECTION_HEADER)
  }

  hello(): Buffer {
    const { noise, ephemeral, keys } = this
    const { serverKey, staticKey, clientPayload } = keys
    const { publicKey } = ephemeral
    if (!serverKey) {
      noise.mixHash(publicKey)
      return encode(HandshakeMessage, { clientHello: { ephemeral: publicKey } })
    }
    const server = importPublicKey(serverKey)
    noise.mixHash(serverKey)
    noise.mixHash(publicKey)
    noise.mixKey(agree(ephemeral.handle, server))
    const sealedKey = noise.encrypt(staticKey.publicKey)
    noise.mixKey(agree(staticKey.handle, server))
    const payload = noise.encrypt(clientPayload)
    return encode(HandshakeMessage, {
      clientHello: { ephemeral: publicKey, static: sealedKey, payload }
    })
  }

  /** Checks the server with its answer, which gives the keys of the connection. */
  finish(response: Buffer): Agreement {
    const hello = parseServerHello(response)
    try {
      if (!this.keys.serverKey) return this.introduce(hello)
      if (!hello.static) return this.resume(this.keys.serverKey, hello)
      this.noise = new NoiseHandshake('XXfallback', CONNECTION_HEADER)
      this.noise.mixHash(this.ephemeral.publicKey)
      return this.introduce(hello)
    } catch (cause) {
      if (cause instanceof ArgoticError) throw cause
      throw new ArgoticError('HANDSHAKE_FAILED', 'The server failed the Noise handshake', { cause })
    }
  }

  private introduce({ ephemeral, static: sealedStatic, payload }: ServerHello): Agreement {
    const { noise } = this
    const { staticKey, clientPayload, rootKey } = this.keys
    if (!sealedStatic) throw incompleteHandshake()
    const serverEphemeral = importPublicKey(ephemeral)
    noise.mixHash(ephemeral)
    noise.mixKey(agree(this.ephemeral.handle, serverEphemeral))
    const serverKey = noise.decrypt(sealedStatic)
    noise.mixKey(agree(this.ephemeral.handle, importPublicKey(serverKey)))
    verifyCertificate(noise.decrypt(payload), serverKey, rootKey)
    const sealedKey = noise.encrypt(staticKey.publicKey)
    noise.mixKey(agree(staticKey.handle, serverEphemeral))
    const message = encode(HandshakeMessage, {
      clientFinish: { static: sealedKey, payload: noise.encrypt(clientPayload) }
    })
    return { message, ciphers: ciphersOf(noise), serverKey }
  }

  /** The server has proved that it still has the key whose certificate was checked the first time. */
  private resume(serverKey: Buffer, { ephemeral, payload }: ServerHello): Agreement {
    const { noise } = this
    const serverEphemeral = importPublicKey(ephemeral)
    noise.mixHash(ephemeral)
    noise.mixKey(agree(this.ephemeral.handle, serverEphemeral))
    noise.mixKey(agree(this.keys.staticKey.handle, serverEphemeral))
    noise.decrypt(payload)
    return { message: undefined, ciphers: ciphersOf(noise), serverKey }
  }
}

function ciphersOf(noise: NoiseHandshake): Ciphers {
  const [outgoing, incoming] = noise.split()
  return { outgoing, incoming }
}

function parseServerHello(response: Buffer): ServerHello {
  const { serverHello } = decode(HandshakeMessage, response)
  if (!serverHello?.ephemeral || !serverHello.payload) throw incompleteHandshake()
  const { ephemeral, payload } = serverHello
  return { ...serverHello, ephemeral, payload }
}

function incompleteHandshake(): ArgoticError {
  return new ArgoticError('HANDSHAKE_FAILED', 'The server sent an incomplete handshake')
}

function verifyCertificate(chain: Buffer, serverStatic: Buffer, rootKey: Uint8Array): void {
  const { leaf, intermediate } = decode(CertChain, chain)
  const intermediateDetails = verifyLink(intermediate, rootKey)
  const leafDetails = verifyLink(leaf, intermediateDetails.key!)
  if (leafDetails.issuerSerial !== intermediateDetails.serial) {
    throw new ArgoticError('HANDSHAKE_FAILED', 'The server certificate has another issuer')
  }
  if (!equalBytes(leafDetails.key!, serverStatic)) {
    throw new ArgoticError('HANDSHAKE_FAILED', 'The server certificate is for another key')
  }
}

function verifyLink(
  certificate: proto.CertChain.NoiseCertificate | undefined,
  issuerKey: Uint8Array
): proto.CertChain.NoiseCertificate.Details {
  if (
    !certificate?.details ||
    !certificate.signature ||
    !verifyXeddsa(issuerKey, certificate.details, certificate.signature)
  ) {
    throw new ArgoticError('HANDSHAKE_FAILED', 'The server certificate has an invalid signature')
  }
  const details = decode(NoiseCertificateDetails, certificate.details)
  if (details.key?.length !== 32) {
    throw new ArgoticError('HANDSHAKE_FAILED', 'The server certificate has no key')
  }
  const now = Date.now() / 1000
  if (now < Number(details.notBefore ?? 0) || now > Number(details.notAfter ?? Infinity)) {
    throw new ArgoticError(
      'HANDSHAKE_FAILED',
      'The server certificate is not valid now. Check the clock of this machine'
    )
  }
  return details
}
