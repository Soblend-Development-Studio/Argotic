import { randomUUID } from 'node:crypto'
import { open, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PIECE_SIZE } from './pieces.ts'

const MAX_IN_MEMORY = 4_194_304

/** Keeps something to read it later: in memory while it is small, and then in a temporary file. */
export class Spool {
  private pieces: Uint8Array[] = []
  private size = 0
  private path = ''
  private file: FileHandle | undefined

  async write(piece: Uint8Array): Promise<void> {
    this.pieces.push(piece)
    this.size += piece.length
    if (this.size <= MAX_IN_MEMORY) return
    if (!this.file) {
      this.path = join(tmpdir(), `argotic-${randomUUID()}`)
      this.file = await open(this.path, 'wx+', 0o600)
    }
    for (const waiting of this.pieces) await this.file.appendFile(waiting)
    this.pieces = []
  }

  /** From the beginning each time. */
  async *read(): AsyncGenerator<Uint8Array> {
    if (!this.file) {
      yield* this.pieces
      return
    }
    const options = { start: 0, autoClose: false, highWaterMark: PIECE_SIZE }
    yield* this.file.createReadStream(options) as AsyncIterable<Buffer>
  }

  async dispose(): Promise<void> {
    this.pieces = []
    if (!this.file) return
    await this.file.close()
    await rm(this.path, { force: true })
  }
}
