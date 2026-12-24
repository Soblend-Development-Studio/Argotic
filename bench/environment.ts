import { arch, availableParallelism, cpus, totalmem, version } from 'node:os'
import { LIBRARIES, versionOf, type LibraryName } from './libraries.ts'

export interface Environment {
  date: string
  node: string
  v8: string
  openssl: string
  system: string
  processor: string
  threads: number
  memoryGb: number
  libraries: Record<LibraryName, string>
}

export function describeEnvironment(): Environment {
  const versions = LIBRARIES.map(library => [library, versionOf(library)] as const)
  return {
    date: new Date().toISOString().slice(0, 10),
    node: process.versions.node,
    v8: process.versions.v8,
    openssl: process.versions.openssl,
    system: `${version()} (${arch()})`,
    processor: cpus()[0].model.trim(),
    threads: availableParallelism(),
    memoryGb: Math.round(totalmem() / 2 ** 30),
    libraries: Object.fromEntries(versions) as Record<LibraryName, string>
  }
}
