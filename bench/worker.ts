import { finishWith } from './child.ts'
import type { LibraryName } from './libraries.ts'
import { SCENARIOS, type ScenarioName } from './scenarios/index.ts'

const [library, scenario, options] = process.argv.slice(2) as [LibraryName, ScenarioName, string]
const measure = SCENARIOS[scenario] as (library: LibraryName, options: unknown) => Promise<unknown>
finishWith(await measure(library, JSON.parse(options)))
