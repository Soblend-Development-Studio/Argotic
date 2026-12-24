import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { encodeQr, renderQr, type QrMatrix } from '../../src/index.ts'

function draw(matrix: QrMatrix): string {
  return matrix.map(row => row.map(Number).join('')).join('\n')
}

// The expected codes were drawn by the package qrcode 1.5.4.
const ARGOTIC = `
111111101011101111111
100000100011001000001
101110101101001011101
101110101100101011101
101110101001001011101
100000100111101000001
111111101010101111111
000000000001100000000
111100101111110011101
011001000011111100111
101110100111000001111
000010000101001101000
000111111100100100000
000000001001001010001
111111100011100111100
100000100010000001111
101110100110111011111
101110101101001001110
101110101000101001000
100000101000010000001
111111101100010111100
`.trim()

test('draws the same code as another encoder', () => {
  assert.equal(draw(encodeQr('Argotic', 3)), ARGOTIC)
})

test('draws every kind of version', () => {
  const vectors: [length: number, mask: number, size: number, sha256: string][] = [
    [17, 0, 21, '0782c90cb767c0aa55e762d47b7ad818'],
    [106, 1, 37, '60431460086595924e4680f8c8b4c547'],
    [230, 2, 53, '25eb9baa9b8240f0c41dc1b21528ee4f'],
    [260, 4, 57, 'a3cb478397d12331508470eeb8b86471'],
    [271, 5, 57, '6a25e9a5350cb16008c59e2ba4c06d9d'],
    [700, 6, 89, '0d74d3034dfe8fc9e71cc755891c2903'],
    [2953, 7, 177, '8c863924c8aaa075d1fc350b775863ce']
  ]
  for (const [length, mask, size, sha256] of vectors) {
    const matrix = encodeQr('argotic '.repeat(400).slice(0, length), mask)
    assert.equal(matrix.length, size)
    const hash = createHash('sha256').update(draw(matrix)).digest('hex')
    assert.equal(hash.slice(0, 32), sha256, `${length} characters`)
  }
})

test('rejects what does not fit in a code', () => {
  assert.throws(() => encodeQr('a'.repeat(2954)), { code: 'INVALID_ARGUMENT' })
})

test('is drawn in the terminal with two squares in each character', () => {
  const matrix = encodeQr('Argotic')
  const lines = renderQr('Argotic').split('\n')
  assert.equal(lines.length, Math.ceil((matrix.length + 4) / 2))
  const drawn = lines.flatMap(line => {
    const text = line.slice('\x1b[30;107m'.length, -'\x1b[0m'.length)
    return ['▀█', '▄█'].map(dark => Array.from(text, character => dark.includes(character)))
  })
  assert.deepEqual(
    drawn.slice(2, matrix.length + 2).map(row => row.slice(2, -2)),
    matrix
  )
  assert.ok(drawn.slice(0, 2).every(row => !row.includes(true)))
})
