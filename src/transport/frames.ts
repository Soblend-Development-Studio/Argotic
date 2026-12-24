import { ArgoticError } from '../errors.ts'

export const FRAME_HEADER_SIZE = 3
const MAX_FRAME_SIZE = 2 ** 24

/** Splits a byte stream into frames prefixed with a 3-byte big-endian length. */
export class FrameReader {
  private readonly onFrame: (frame: Buffer) => void
  private pending: Buffer | undefined
  private filled = 0

  constructor(onFrame: (frame: Buffer) => void) {
    this.onFrame = onFrame
  }

  /** Frames that arrive whole are views over `chunk`; the rest are assembled in a copy. */
  push(chunk: Buffer): void {
    let offset = this.pending ? this.fill(chunk) : 0
    while (offset < chunk.length) {
      const available = chunk.length - offset
      const size =
        available < FRAME_HEADER_SIZE
          ? FRAME_HEADER_SIZE
          : FRAME_HEADER_SIZE + chunk.readUIntBE(offset, 3)
      if (available < size) {
        this.pending = Buffer.allocUnsafe(size)
        this.filled = chunk.copy(this.pending, 0, offset)
        return
      }
      this.onFrame(chunk.subarray(offset + FRAME_HEADER_SIZE, offset + size))
      offset += size
    }
  }

  /** Completes the pending frame and returns how much of the chunk it used. */
  private fill(chunk: Buffer): number {
    let offset = 0
    while (this.pending && offset < chunk.length) {
      const copied = chunk.copy(this.pending, this.filled, offset)
      this.filled += copied
      offset += copied
      if (this.filled < this.pending.length) return offset
      const size = FRAME_HEADER_SIZE + this.pending.readUIntBE(0, 3)
      if (this.pending.length < size) {
        const grown = Buffer.allocUnsafe(size)
        this.pending.copy(grown)
        this.pending = grown
        continue
      }
      const frame = this.pending.subarray(FRAME_HEADER_SIZE)
      this.pending = undefined
      this.onFrame(frame)
    }
    return offset
  }
}

export function writeFrameLength(target: Buffer, offset: number, length: number): void {
  if (length >= MAX_FRAME_SIZE) {
    throw new ArgoticError('INVALID_ARGUMENT', `A frame of ${length} bytes is too large`)
  }
  target.writeUIntBE(length, offset, FRAME_HEADER_SIZE)
}
