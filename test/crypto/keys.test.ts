import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { littleEndianToBigInt, multiplyBase } from '../../src/crypto/edwards.ts'
import {
  XeddsaVerifier,
  agree,
  generateDhKeyPair,
  generateSigningKeyPair,
  importPublicKey,
  importSigningKeyPair,
  restoreDhKeyPair,
  restoreSigningKeyPair,
  signXeddsa,
  verifyXeddsa
} from '../../src/crypto/keys.ts'
import { randomBytes, sha512 } from '../../src/crypto/primitives.ts'

const hex = (text: string) => Buffer.from(text, 'hex')

test('X25519 matches RFC 7748, section 6.1', () => {
  const alice = restoreDhKeyPair(
    hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a')
  )
  const bob = restoreDhKeyPair(
    hex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb')
  )
  assert.deepEqual(
    alice.publicKey,
    hex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a')
  )
  assert.deepEqual(
    bob.publicKey,
    hex('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f')
  )
  const shared = hex('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742')
  assert.deepEqual(agree(alice.handle, importPublicKey(bob.publicKey)), shared)
  assert.deepEqual(agree(bob.handle, importPublicKey(alice.publicKey)), shared)
})

test('multiplyBase matches the public keys of RFC 8032, section 7.1', () => {
  const vectors = [
    [
      '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
      'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
    ],
    [
      'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
      'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025'
    ]
  ]
  for (const [seed, publicKey] of vectors) {
    const scalar = sha512(hex(seed)).subarray(0, 32)
    scalar[0] &= 0xf8
    scalar[31] = (scalar[31] & 0x7f) | 0x40
    assert.deepEqual(multiplyBase(littleEndianToBigInt(scalar)), hex(publicKey))
  }
})

describe('XEdDSA', () => {
  test('verifies signatures made by other implementations', () => {
    const vectors = [
      {
        origin: 'libsignal, in baileys-core 0.6.1',
        message: Buffer.from('Argotic XEdDSA vector 0'),
        publicKey: 'f3855eed057216c7f589c53c64c02532620e8001ec2b93ed81a04cd1a2b65543',
        signature:
          'cd36917be2a72d8602c7a249f31e57f08e7f4e4c44a4fe378e9046a82841431e' +
          '85a1d84ae46329ca92e2345dfe78a3ff80d787f65fb4bb1f53c8ebc199c53803'
      },
      {
        origin: 'zapo-js 1.14.0',
        message: Buffer.from('Argotic XEdDSA vector 1'),
        publicKey: '749668c9819018d2584e96d4336e227ab0e3b0cb3eebc37731c6d11c7fb94332',
        signature:
          'd747d7ee49e2c34a6ff55acc3e7bb6c49fb159c83cc8d4e3f1270dc78b44b92a' +
          '1ae63f912c732b64b8dba1ddbebe7806e1fff7155bc105d9900d4b41346c1084'
      },
      {
        origin: 'libsignal-protocol-java, with the key sign in the last bit',
        message: hex('05edce9d9c415ca78cb7252e72c2c4a554d3eb29485a0e1d503118d1a82d99fb4a'),
        publicKey: 'ab7e717d4a163b7d9a1d8071dfe9dcf8cdcd1cea3339b6356be84d887e322c64',
        signature:
          '5de88ca9a89b4a115da79109c67c9c7464a3e4180274f1cb8c63c2984e286dfb' +
          'ede82deb9dcd9fae0bfbb821569b3d9001bd8130cd11d486cef047bd60b86e88'
      }
    ]
    for (const { origin, message, publicKey, signature } of vectors) {
      assert.ok(verifyXeddsa(hex(publicKey), message, hex(signature)), origin)
      assert.ok(!verifyXeddsa(hex(publicKey), Buffer.from('other'), hex(signature)), origin)
    }
  })

  test('signs with its own keys through native Ed25519', () => {
    for (let round = 0; round < 50; round++) {
      const pair = generateSigningKeyPair()
      const message = randomBytes(round * 7)
      const signature = signXeddsa(pair, message)
      assert.equal(signature[63] & 0x80, 0, 'the specification reserves the last bit')
      assert.ok(verifyXeddsa(pair.publicKey, message, signature))
      assert.deepEqual(restoreSigningKeyPair(pair.seed!)!.publicKey, pair.publicKey)
    }
  })

  test('signs with imported keys that have no seed', () => {
    for (let round = 0; round < 8; round++) {
      const pair = importSigningKeyPair(randomBytes(32))
      const message = randomBytes(40)
      const signature = signXeddsa(pair, message)
      assert.equal(signature[63] & 0x80, 0)
      assert.ok(verifyXeddsa(pair.publicKey, message, signature))
      assert.notDeepEqual(signXeddsa(pair, message), signature, 'signatures are randomized')
    }
  })

  test('rejects altered messages, signatures and sizes', () => {
    const pair = generateSigningKeyPair()
    const message = randomBytes(64)
    const signature = signXeddsa(pair, message)
    const verifier = new XeddsaVerifier(pair.publicKey)
    for (const index of [0, 31, 32, 62]) {
      const altered = Buffer.from(signature)
      altered[index] ^= 0x10
      assert.ok(!verifier.verify(message, altered))
    }
    assert.ok(!verifier.verify(message.subarray(1), signature))
    assert.ok(!verifier.verify(message, signature.subarray(1)))
    assert.ok(!verifyXeddsa(generateSigningKeyPair().publicKey, message, signature))
  })

  test('signing keys also work for key agreement', () => {
    const signing = generateSigningKeyPair()
    const other = generateDhKeyPair()
    assert.deepEqual(
      agree(signing.handle, importPublicKey(other.publicKey)),
      agree(other.handle, importPublicKey(signing.publicKey))
    )
  })
})
