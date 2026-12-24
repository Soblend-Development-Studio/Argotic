import { hkdfSha256 } from '../crypto/primitives.ts'

const SIZE = 128
const INFO = 'WhatsApp Patch Integrity'

/**
 * Hash of a set that can be updated without reading all of it: values are added and removed in any
 * order, and the result only depends on the ones that are left.
 */
export class LtHash {
  readonly bytes: Buffer

  constructor(bytes: Buffer = Buffer.alloc(SIZE)) {
    this.bytes = bytes
  }

  add(value: Uint8Array): void {
    this.combine(value, 1)
  }

  remove(value: Uint8Array): void {
    this.combine(value, -1)
  }

  private combine(value: Uint8Array, sign: -1 | 1): void {
    const { bytes } = this
    const expanded = hkdfSha256(value, SIZE, INFO)
    for (let position = 0; position < SIZE; position += 2) {
      const sum = bytes.readUInt16LE(position) + sign * expanded.readUInt16LE(position)
      bytes.writeUInt16LE(sum & 0xffff, position)
    }
  }
}
