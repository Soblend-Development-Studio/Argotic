import { measureCodec } from './codec.ts'
import { measureConversation } from './conversation.ts'
import { measureFlood } from './flood.ts'
import { measureMemory } from './memory.ts'
import { measureSignal } from './signal.ts'
import { measureStartup } from './startup.ts'

export const SCENARIOS = {
  codec: measureCodec,
  signal: measureSignal,
  conversation: measureConversation,
  flood: measureFlood,
  memory: measureMemory,
  startup: measureStartup
}

export type ScenarioName = keyof typeof SCENARIOS
