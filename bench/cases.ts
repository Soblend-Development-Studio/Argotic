import type { Storage } from './clients/client.ts'
import type { SCENARIOS, ScenarioName } from './scenarios/index.ts'

type OptionsOf<Name extends ScenarioName> = Omit<Parameters<(typeof SCENARIOS)[Name]>[1], 'storage'>

interface CaseOf<Name extends ScenarioName> {
  scenario: Name
  /** Only for the scenarios that connect a client. */
  storage?: Storage['kind']
  full: OptionsOf<Name>
  /** To see that everything works. The results mean nothing. */
  quick: OptionsOf<Name>
}

export type Case = { [Name in ScenarioName]: CaseOf<Name> }[ScenarioName]

const conversation: CaseOf<'conversation'> = {
  scenario: 'conversation',
  full: { people: 20, warmUp: 1000, turns: 2000 },
  quick: { people: 5, warmUp: 50, turns: 50 }
}

const flood: CaseOf<'flood'> = {
  scenario: 'flood',
  full: { people: 20, warmUp: 1000, messages: 10_000, concurrency: 32 },
  quick: { people: 5, warmUp: 50, messages: 200, concurrency: 32 }
}

export const CASES: readonly Case[] = [
  {
    scenario: 'codec',
    full: { warmUp: 20_000, count: 20_000 },
    quick: { warmUp: 200, count: 200 }
  },
  {
    scenario: 'signal',
    full: { warmUp: 2000, count: 4000 },
    quick: { warmUp: 100, count: 100 }
  },
  { ...conversation, storage: 'memory' },
  { ...conversation, storage: 'sqlite' },
  { ...flood, storage: 'memory' },
  { ...flood, storage: 'sqlite' },
  {
    scenario: 'memory',
    storage: 'sqlite',
    full: { sessions: 100, people: 10, turns: 50 },
    quick: { sessions: 20, people: 2, turns: 4 }
  },
  {
    scenario: 'startup',
    storage: 'sqlite',
    full: { starts: 10 },
    quick: { starts: 1 }
  }
]

export function nameOf({ scenario, storage }: Pick<Case, 'scenario' | 'storage'>): string {
  return storage ? `${scenario}-${storage}` : scenario
}
