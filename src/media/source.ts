import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { ArgoticError, MediaError } from '../errors.ts'
import type { ConvertibleFile } from './converter.ts'
import type { MediaFile } from './file.ts'
import { bodyOf, type HttpClient } from '../transport/http.ts'
import { PIECE_SIZE } from './pieces.ts'

/**
 * Where a file comes from. A plain text is not one of the options: it may have been written by
 * somebody else, who could then make a bot send its own files.
 */
export type MediaSource =
  AsyncIterable<Uint8Array> | MediaFile | Uint8Array | { path: string } | { url: URL | string }

export interface Source {
  name: string | undefined
  /** Whether it can be read more than once. */
  repeatable: boolean
  read(): AsyncIterable<Uint8Array>
}

export function isMediaFile(source: MediaSource): source is MediaFile {
  return typeof source === 'object' && 'directPath' in source
}

/** What is in this computer, and can be read as many times as needed. */
export function isLocal(source: MediaSource): source is ConvertibleFile {
  return source instanceof Uint8Array || (typeof source === 'object' && 'path' in source)
}

export function openSource(
  source: Exclude<MediaSource, MediaFile>,
  http: HttpClient,
  signal: AbortSignal
): Source {
  if (source instanceof Uint8Array) {
    return { name: undefined, repeatable: true, read: () => slice(source) }
  }
  if (typeof source === 'object') {
    if (Symbol.asyncIterator in source) {
      return { name: undefined, repeatable: false, read: () => onlyBytes(source) }
    }
    if ('path' in source) {
      const { path } = source
      const read = () => createReadStream(path, { highWaterMark: PIECE_SIZE })
      return { name: basename(path), repeatable: true, read }
    }
    if ('url' in source) {
      const url = new URL(source.url)
      const name = decodeURIComponent(basename(url.pathname))
      return { name, repeatable: false, read: () => fetchFile(url, http, signal) }
    }
  }
  throw new ArgoticError(
    'INVALID_ARGUMENT',
    'A file has to be given as bytes, a stream, { path }, { url } or a file already uploaded'
  )
}

async function* slice(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  for (let start = 0; start < bytes.length; start += PIECE_SIZE) {
    if (start > 0) await nextTurn()
    yield bytes.subarray(start, start + PIECE_SIZE)
  }
}

/** A stream can also give texts or objects, and encrypting them would send something else. */
async function* onlyBytes(pieces: AsyncIterable<unknown>): AsyncGenerator<Uint8Array> {
  for await (const piece of pieces) {
    if (!(piece instanceof Uint8Array)) {
      throw new ArgoticError('INVALID_ARGUMENT', 'The stream of a file has to give bytes')
    }
    yield piece
  }
}

async function* fetchFile(
  url: URL,
  http: HttpClient,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const answer = await http.get(url, { signal }).catch((cause: unknown) => {
    signal.throwIfAborted()
    if (cause instanceof ArgoticError && cause.code === 'INVALID_ARGUMENT') throw cause
    throw new MediaError('unreachable', `${url.host} could not be reached`, { cause })
  })
  const { statusCode: status } = answer
  if (status !== 200) {
    answer.destroy()
    throw new MediaError('unreachable', `${url.host} answered ${status}`, { status })
  }
  yield* bodyOf(answer)
}
