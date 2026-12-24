/** The same memory as a Buffer. Decoded messages already carry buffers, although typed wider. */
export function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** A copy for something that lives long. A slice of the pool of Node.js would keep 8 KB alive. */
export function ownCopy(bytes: Uint8Array): Buffer {
  const output = Buffer.allocUnsafeSlow(bytes.length)
  output.set(bytes)
  return output
}

export function uint24(value: number): Buffer {
  return uint32(value).subarray(1)
}

export function uint32(value: number): Buffer {
  const output = Buffer.alloc(4)
  output.writeUInt32BE(value)
  return output
}

export function uint64(value: number): Buffer {
  const output = Buffer.alloc(8)
  output.writeBigUInt64BE(BigInt(value))
  return output
}
