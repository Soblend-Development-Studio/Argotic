import type { MediaDetails } from '../file.ts'
import { formatOf } from './formats.ts'
import type { Parser, Step } from './parser.ts'

/** Enough to tell any format from the others. */
const HEAD_SIZE = 64

/** Learns what it can about a file while it goes by, without keeping it. */
export class Probe {
  mimeType: string | undefined
  details: MediaDetails = {}
  private parser: Parser | undefined
  private step: Step = { take: HEAD_SIZE, skip: 0 }
  private pending: Uint8Array[] = []
  private available = 0
  private finished = false

  push(piece: Uint8Array): void {
    if (this.finished) return
    if (this.step.skip >= piece.length) {
      this.step.skip -= piece.length
      return
    }
    this.pending.push(piece)
    this.available += piece.length
    if (this.available >= this.step.skip + this.step.take) this.advance()
  }

  /** To be called when the file ends. */
  finish(): void {
    if (!this.finished) this.advance()
    // Whatever the parser asks for is not coming, so it has to do with what it has.
    while (!this.finished) this.resume(undefined)
  }

  private advance(): void {
    let data = Buffer.concat(this.pending)
    if (!this.parser) this.start(data)
    while (!this.finished) {
      const { step } = this
      const skipped = Math.min(step.skip, data.length)
      data = data.subarray(skipped)
      step.skip -= skipped
      if (step.skip > 0 || data.length < step.take) break
      const taken = data.subarray(0, step.take)
      data = data.subarray(step.take)
      this.resume(taken)
    }
    this.pending = data.length > 0 ? [data] : []
    this.available = data.length
  }

  private start(head: Buffer): void {
    const format = formatOf(head.subarray(0, HEAD_SIZE))
    this.mimeType = format?.mimeType
    this.parser = format?.parse?.()
    this.resume(undefined)
  }

  private resume(data: Buffer | undefined): void {
    try {
      const result = this.parser?.next(data)
      if (result && !result.done) {
        this.step = { ...result.value }
        return
      }
      if (result?.done) this.details = result.value
    } catch (error) {
      // The numbers inside a damaged file can point outside of it. It can be sent all the same.
      if (!(error instanceof RangeError)) throw error
    }
    this.finished = true
    this.pending = []
  }
}

/** The same for a file that is already in memory. */
export function probeFile(file: Uint8Array): Pick<Probe, 'details' | 'mimeType'> {
  const probe = new Probe()
  probe.push(file)
  probe.finish()
  return probe
}
