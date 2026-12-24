import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  aesCtr,
  aesGcmDecrypt,
  aesGcmEncrypt,
  equalBytes,
  hkdfSha256,
  hmacSha256,
  hmacSha512,
  randomBytes,
  sha256,
  sha512
} from '../../src/crypto/primitives.ts'

const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex')

describe('primitives against published vectors', () => {
  test('SHA-2 (FIPS 180-4)', () => {
    assert.deepEqual(
      sha256('abc'),
      hex('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    )
    assert.deepEqual(
      sha512(Buffer.from('abc')),
      hex(
        'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
          '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f'
      )
    )
  })

  test('HMAC (RFC 4231, cases 1 and 2)', () => {
    assert.deepEqual(
      hmacSha256(Buffer.alloc(20, 0x0b), Buffer.from('Hi There')),
      hex('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7')
    )
    assert.deepEqual(
      hmacSha512(Buffer.from('Jefe'), Buffer.from('what do ya want for nothing?')),
      hex(
        '164b7a7bfcf819e2e395fbe73b56e0a387bd64222e831fd610270cd7ea250554' +
          '9758bf75c05a994a6d034f65f8f0e6fdcaeab1a34d4a6b4b636e070a38bce737'
      )
    )
  })

  test('HKDF (RFC 5869, cases 1 and 3)', () => {
    const secret = Buffer.alloc(22, 0x0b)
    assert.deepEqual(
      hkdfSha256(secret, 42, hex('f0f1f2f3f4f5f6f7f8f9'), hex('000102030405060708090a0b0c')),
      hex('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865')
    )
    assert.deepEqual(
      hkdfSha256(secret, 42, ''),
      hex('8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8')
    )
  })

  test('AES-256-GCM (NIST GCM test case 16)', () => {
    const key = hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308')
    const iv = hex('cafebabefacedbaddecaf888')
    const additionalData = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2')
    const plaintext = hex(
      'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72' +
        '1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'
    )
    const sealed = hex(
      '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa' +
        '8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662' +
        '76fc6ece0f4e1768cddf8853bb2d551b'
    )
    assert.deepEqual(aesGcmEncrypt(key, iv, plaintext, additionalData), sealed)
    assert.deepEqual(aesGcmDecrypt(key, iv, sealed, additionalData), plaintext)
    sealed[0] ^= 1
    assert.throws(() => aesGcmDecrypt(key, iv, sealed, additionalData))
  })

  test('AES-256-CBC (NIST SP 800-38A, F.2.5)', () => {
    const key = hex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4')
    const iv = hex('000102030405060708090a0b0c0d0e0f')
    const plaintext = hex('6bc1bee22e409f96e93d7e117393172a')
    const ciphertext = aesCbcEncrypt(key, iv, plaintext)
    assert.equal(ciphertext.length, 32)
    assert.deepEqual(ciphertext.subarray(0, 16), hex('f58c4c04d6e5f1ba779eabfb5f7bfbd6'))
    assert.deepEqual(aesCbcDecrypt(key, iv, ciphertext), plaintext)
  })

  test('AES-256-CTR (NIST SP 800-38A, F.5.5)', () => {
    const key = hex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4')
    const iv = hex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff')
    const plaintext = hex('6bc1bee22e409f96e93d7e117393172a')
    assert.deepEqual(aesCtr(key, iv, plaintext), hex('601ec313775789a5b7a7f504bbf3d228'))
  })
})

test('aesCbcDecrypt rejects bad alignment and padding', () => {
  const key = Buffer.alloc(32, 1)
  const iv = Buffer.alloc(16, 2)
  for (const size of [0, 1, 15, 16, 17, 100]) {
    const plaintext = randomBytes(size)
    assert.deepEqual(aesCbcDecrypt(key, iv, aesCbcEncrypt(key, iv, plaintext)), plaintext)
  }
  assert.equal(aesCbcDecrypt(key, iv, Buffer.alloc(0)), undefined)
  assert.equal(aesCbcDecrypt(key, iv, Buffer.alloc(17)), undefined)
  const wrongKey = Buffer.alloc(32, 3)
  const ciphertext = aesCbcEncrypt(key, iv, Buffer.alloc(64))
  assert.notDeepEqual(aesCbcDecrypt(wrongKey, iv, ciphertext), Buffer.alloc(64))
})

test('randomBytes does not repeat across pool refills', () => {
  const seen = new Set<string>()
  for (let index = 0; index < 2000; index++) seen.add(randomBytes(16).toString('hex'))
  assert.equal(seen.size, 2000)
  assert.equal(randomBytes(100_000).length, 100_000)
})

test('equalBytes compares content and length', () => {
  assert.ok(equalBytes(Buffer.from('abc'), Buffer.from('abc')))
  assert.ok(!equalBytes(Buffer.from('abc'), Buffer.from('abd')))
  assert.ok(!equalBytes(Buffer.from('abc'), Buffer.from('abcd')))
})
