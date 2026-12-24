import { readFileSync } from 'node:fs'
import type * as Decoder from '../src/binary/decoder.ts'
import type * as Encoder from '../src/binary/encoder.ts'
import type * as Argotic from '../src/index.ts'
import type * as Proto from '../src/proto/index.ts'
import type * as Credentials from '../src/session/credentials.ts'
import type * as KeyRing from '../src/signal/keyring.ts'
import type * as SenderKey from '../src/signal/sender-key.ts'
import type * as SessionStore from '../src/store/session-store.ts'
import type * as Sqlite from '../src/store/sqlite.ts'
import type * as Testing from '../src/testing/index.ts'

export const LIBRARIES = ['argotic', 'baileys'] as const

export type LibraryName = (typeof LIBRARIES)[number]

interface ArgoticModules {
  'index.js': typeof Argotic
  'binary/decoder.js': typeof Decoder
  'binary/encoder.js': typeof Encoder
  'proto/index.js': typeof Proto
  'session/credentials.js': typeof Credentials
  'signal/keyring.js': typeof KeyRing
  'signal/sender-key.js': typeof SenderKey
  'store/session-store.js': typeof SessionStore
  'store/sqlite.js': typeof Sqlite
  'testing/index.js': typeof Testing
}

/** Loads the compiled code, which is what users install, and not the sources. */
export async function loadArgotic<Path extends keyof ArgoticModules>(
  path: Path
): Promise<ArgoticModules[Path]> {
  const module: unknown = await import(new URL(`../dist/${path}`, import.meta.url).href)
  return module as ArgoticModules[Path]
}

export function versionOf(library: LibraryName): string {
  const path =
    library === 'argotic'
      ? new URL('../package.json', import.meta.url)
      : new URL(`../node_modules/${library}/package.json`, import.meta.url)
  return (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version
}
