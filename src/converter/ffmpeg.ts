import { execFile } from 'node:child_process'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ArgoticError } from '../errors.ts'
import { Limiter } from '../limiter.ts'
import type { ConvertibleFile } from '../media/converter.ts'
import { formatOf } from '../media/probe/formats.ts'

const run = promisify(execFile)

const HEAD_SIZE = 64
/** Each one uses several cores. */
const MAX_AT_ONCE = 2
const TIMEOUT_MS = 60_000

/** Runs FFmpeg, which reads and writes files because some formats cannot go through a pipe. */
export class Ffmpeg {
  private readonly command: string
  private readonly turns = new Limiter(MAX_AT_ONCE)

  constructor(command: string) {
    this.command = command
  }

  /** `options` say what to do with the file, and `extension` the format of the result. */
  convert(file: ConvertibleFile, options: readonly string[], extension: string): Promise<Buffer> {
    return this.turns.run(async () => {
      const folder = await mkdtemp(join(tmpdir(), 'argotic-'))
      try {
        const input = file instanceof Uint8Array ? join(folder, 'input') : file.path
        if (file instanceof Uint8Array) await writeFile(input, file)
        await requireMedia(input)
        const output = join(folder, `output.${extension}`)
        // Some formats can name other files or addresses, and this one may come from anybody.
        const safety = ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file']
        await run(this.command, [...safety, '-i', input, ...options, output], {
          timeout: TIMEOUT_MS
        })
        return await readFile(output)
      } catch (cause) {
        if (cause instanceof ArgoticError) throw cause
        const isMissing = (cause as NodeJS.ErrnoException).code === 'ENOENT'
        const message = isMissing
          ? `FFmpeg is not installed, or it is not in "${this.command}"`
          : 'FFmpeg could not convert the file'
        throw new ArgoticError('MEDIA_FAILED', message, { cause })
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    })
  }
}

/** A list of files to play is a text, which FFmpeg would follow. */
async function requireMedia(path: string): Promise<void> {
  const file = await open(path)
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_SIZE), 0, HEAD_SIZE, 0)
    if (formatOf(buffer.subarray(0, bytesRead))) return
    throw new ArgoticError('MEDIA_FAILED', 'The file is not in a known format')
  } finally {
    await file.close()
  }
}
