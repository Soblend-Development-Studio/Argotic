import type { LibraryName } from '../libraries.ts'
import { loadArgoticEngine } from './argotic.ts'
import { loadBaileysEngine } from './baileys.ts'
import type { Engine } from './engine.ts'

export const ENGINES: Record<LibraryName, () => Promise<Engine>> = {
  argotic: loadArgoticEngine,
  baileys: loadBaileysEngine
}
