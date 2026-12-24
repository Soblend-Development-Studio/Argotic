import { ArgoticError } from '../errors.ts'
import { correctionFor } from './reed-solomon.ts'

// Tables of ISO/IEC 18004 for the lowest level of correction, by version. A screen has no stains.
const CORRECTION_PER_BLOCK = [
  0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30,
  26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30
]
const BLOCKS = [
  0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14,
  15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25
]
const MAX_VERSION = 40
const LOW_CORRECTION = 0b01
const BYTE_MODE = 0b0100

const MASKS: readonly ((row: number, column: number) => boolean)[] = [
  (row, column) => (row + column) % 2 === 0,
  row => row % 2 === 0,
  (_row, column) => column % 3 === 0,
  (row, column) => (row + column) % 3 === 0,
  (row, column) => (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0,
  (row, column) => ((row * column) % 2) + ((row * column) % 3) === 0,
  (row, column) => (((row * column) % 2) + ((row * column) % 3)) % 2 === 0,
  (row, column) => (((row + column) % 2) + ((row * column) % 3)) % 2 === 0
]

/** Squares of a QR code, by rows. True are the dark ones. */
export type QrMatrix = readonly (readonly boolean[])[]

/** Draws a text as a QR code. Without `mask`, chooses the one that is easier to read. */
export function encodeQr(text: string, mask?: number): QrMatrix {
  const data = Buffer.from(text)
  const version = versionFor(data.length)
  const codewords = interleave(packData(data, version), version)
  const candidates = mask === undefined ? MASKS.keys() : [mask]
  let best: Canvas | undefined
  let lowest = Infinity
  for (const candidate of candidates) {
    const canvas = new Canvas(version)
    canvas.drawPatterns(candidate)
    canvas.drawData(codewords, MASKS[candidate])
    const penalty = penaltyOf(canvas.dark)
    if (penalty >= lowest) continue
    lowest = penalty
    best = canvas
  }
  return best!.dark
}

function versionFor(length: number): number {
  for (let version = 1; version <= MAX_VERSION; version++) {
    if (4 + lengthBits(version) + length * 8 <= dataCapacity(version) * 8) return version
  }
  throw new ArgoticError('INVALID_ARGUMENT', 'The text is too long for a QR code')
}

function lengthBits(version: number): number {
  return version < 10 ? 8 : 16
}

/** Bytes for the data, without the ones for its correction. */
function dataCapacity(version: number): number {
  return totalCapacity(version) - BLOCKS[version] * CORRECTION_PER_BLOCK[version]
}

/** Every byte that fits once the fixed patterns are drawn. */
function totalCapacity(version: number): number {
  const patterns = alignmentPositions(version).length
  const alignment = patterns === 0 ? 0 : (25 * patterns - 10) * patterns - 55
  const versionMarks = version < 7 ? 0 : 36
  const squares = (16 * version + 128) * version + 64 - alignment - versionMarks
  return Math.floor(squares / 8)
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const last = version * 4 + 10
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const positions = Array.from({ length: count - 1 }, (_, index) => last - index * step)
  return [6, ...positions.reverse()]
}

function packData(data: Buffer, version: number): Uint8Array {
  const bits: number[] = []
  const append = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1)
  }
  append(BYTE_MODE, 4)
  append(data.length, lengthBits(version))
  for (const byte of data) append(byte, 8)

  const packed = new Uint8Array(dataCapacity(version))
  for (const [index, bit] of bits.entries()) packed[index >> 3] |= bit << (7 - (index & 7))
  // Four zeros mark the end, and the rest is filled with these two in turns.
  const used = Math.ceil(Math.min(bits.length + 4, packed.length * 8) / 8)
  for (let index = used; index < packed.length; index++) {
    packed[index] = (index - used) % 2 === 0 ? 0xec : 0x11
  }
  return packed
}

/** Splits the data into blocks with their own correction, and takes a byte of each in turns. */
function interleave(data: Uint8Array, version: number): Uint8Array {
  const count = BLOCKS[version]
  const correction = CORRECTION_PER_BLOCK[version]
  const size = Math.floor(data.length / count)
  // When they cannot be equal, the last blocks have one byte more.
  const shorter = count - (data.length % count)
  const blocks: Uint8Array[] = []
  for (let index = 0, start = 0; index < count; index++) {
    const end = start + size + (index < shorter ? 0 : 1)
    blocks.push(data.subarray(start, end))
    start = end
  }
  const result: number[] = []
  for (let index = 0; index <= size; index++) {
    for (const block of blocks) if (index < block.length) result.push(block[index])
  }
  const corrections = blocks.map(block => correctionFor(block, correction))
  for (let index = 0; index < correction; index++) {
    for (const bytes of corrections) result.push(bytes[index])
  }
  return Uint8Array.from(result)
}

class Canvas {
  readonly dark: boolean[][]
  private readonly version: number
  private readonly size: number
  /** Squares of the fixed patterns, where there is no data. */
  private readonly reserved: boolean[][]

  constructor(version: number) {
    this.version = version
    this.size = version * 4 + 17
    const blank = () => Array.from({ length: this.size }, () => new Array<boolean>(this.size))
    this.dark = blank().map(row => row.fill(false))
    this.reserved = blank().map(row => row.fill(false))
  }

  drawPatterns(mask: number): void {
    const { size, version } = this
    for (let index = 0; index < size; index++) {
      this.set(6, index, index % 2 === 0)
      this.set(index, 6, index % 2 === 0)
    }
    this.drawFinder(3, 3)
    this.drawFinder(3, size - 4)
    this.drawFinder(size - 4, 3)
    const positions = alignmentPositions(version)
    const last = positions.length - 1
    for (const [i, row] of positions.entries()) {
      for (const [j, column] of positions.entries()) {
        const isOnFinder = (i === 0 && (j === 0 || j === last)) || (i === last && j === 0)
        if (!isOnFinder) this.drawSquares(row, column, 2)
      }
    }
    this.drawFormat(mask)
    if (version >= 7) this.drawVersion()
  }

  /** Goes up and down in columns of two squares, from the bottom right corner. */
  drawData(codewords: Uint8Array, isInverted: (row: number, column: number) => boolean): void {
    const { size } = this
    let index = 0
    for (let right = size - 1; right > 0; right -= 2) {
      // The vertical timing pattern takes a whole column.
      if (right === 6) right = 5
      const isUpwards = ((right + 1) & 2) === 0
      for (let step = 0; step < size; step++) {
        const row = isUpwards ? size - 1 - step : step
        for (const column of [right, right - 1]) {
          if (this.reserved[row][column]) continue
          const bit = ((codewords[index >> 3] ?? 0) >> (7 - (index & 7))) & 1
          this.dark[row][column] = (bit === 1) !== isInverted(row, column)
          index++
        }
      }
    }
  }

  private drawFinder(row: number, column: number): void {
    this.drawSquares(row, column, 4)
  }

  /** Concentric squares around a point: dark in the middle, then light, dark and light. */
  private drawSquares(row: number, column: number, radius: number): void {
    for (let y = -radius; y <= radius; y++) {
      for (let x = -radius; x <= radius; x++) {
        const distance = Math.max(Math.abs(x), Math.abs(y))
        const isDark = radius === 2 ? distance !== 1 : distance !== 2 && distance !== 4
        this.set(row + y, column + x, isDark)
      }
    }
  }

  private drawFormat(mask: number): void {
    const { size } = this
    const data = (LOW_CORRECTION << 3) | mask
    const bits = ((data << 10) | remainderOf(data, 0x537, 10)) ^ 0x5412
    for (let index = 0; index < 15; index++) {
      const isDark = ((bits >> index) & 1) === 1
      if (index < 8) this.set(8, size - 1 - index, isDark)
      else this.set(size - 15 + index, 8, isDark)
      if (index < 6) this.set(index, 8, isDark)
      else if (index < 8) this.set(index + 1, 8, isDark)
      else if (index === 8) this.set(8, 7, isDark)
      else this.set(8, 14 - index, isDark)
    }
    this.set(size - 8, 8, true)
  }

  private drawVersion(): void {
    const { size, version } = this
    const bits = (version << 12) | remainderOf(version, 0x1f25, 12)
    for (let index = 0; index < 18; index++) {
      const isDark = ((bits >> index) & 1) === 1
      const far = size - 11 + (index % 3)
      const near = Math.floor(index / 3)
      this.set(far, near, isDark)
      this.set(near, far, isDark)
    }
  }

  /** What falls outside is ignored: the border of the big patterns does. */
  private set(row: number, column: number, isDark: boolean): void {
    if (row < 0 || column < 0 || row >= this.size || column >= this.size) return
    this.dark[row][column] = isDark
    this.reserved[row][column] = true
  }
}

/** Remainder of dividing two polynomials with coefficients of one bit. */
function remainderOf(value: number, divisor: number, degree: number): number {
  let remainder = value
  for (let step = 0; step < degree; step++) {
    remainder = (remainder << 1) ^ ((remainder >> (degree - 1)) & 1 ? divisor : 0)
  }
  return remainder
}

/** How hard the code is to read, with the four rules of the standard. */
function penaltyOf(dark: QrMatrix): number {
  const size = dark.length
  const columns = dark.map((_, column) => dark.map(row => row[column]))
  let penalty = 0
  for (const line of [...dark, ...columns]) penalty += runPenalty(line) + finderPenalty(line)
  let total = 0
  for (const [y, row] of dark.entries()) {
    for (const [x, isDark] of row.entries()) {
      if (isDark) total++
      if (x === 0 || y === 0) continue
      const above = dark[y - 1]
      if (row[x - 1] === isDark && above[x] === isDark && above[x - 1] === isDark) penalty += 3
    }
  }
  const deviation = Math.abs(total * 20 - size * size * 10)
  return penalty + (Math.ceil(deviation / (size * size)) - 1) * 10
}

/** Five or more squares in a row of the same colour. */
function runPenalty(line: readonly boolean[]): number {
  let penalty = 0
  let run = 0
  for (const [index, isDark] of line.entries()) {
    run = isDark === line[index - 1] ? run + 1 : 1
    if (run === 5) penalty += 3
    else if (run > 5) penalty++
  }
  return penalty
}

/** Something that looks like one of the big squares of the corners. */
function finderPenalty(line: readonly boolean[]): number {
  const text = line.map(Number).join('')
  let penalty = 0
  for (const pattern of ['10111010000', '00001011101']) {
    for (let at = text.indexOf(pattern); at !== -1; at = text.indexOf(pattern, at + 1)) {
      penalty += 40
    }
  }
  return penalty
}
