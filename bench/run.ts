import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { CASES, nameOf, type Case } from './cases.ts'
import { runModule } from './child.ts'
import type { Storage } from './clients/client.ts'
import { describeEnvironment } from './environment.ts'
import { LIBRARIES, type LibraryName } from './libraries.ts'
import { renderReport } from './report.ts'
import { mergeRounds, saveResults, updateResults, type CaseResult } from './results.ts'
import type { Measures } from './scenarios/scenario.ts'

const USAGE = `Usage: npm run bench -- [case…] [--rounds 5] [--save] [--quick]

Compares Argotic with Baileys on this machine. Without cases it runs all of them and
stores the results in bench/results.json. With --save it also stores the results of some cases,
next to the ones that were there. With --quick the results mean nothing: it only serves to see
that everything works.

Cases: ${CASES.map(nameOf).join(', ')}`

const { values: flags, positionals: wanted } = parseArgs({
  allowPositionals: true,
  options: {
    rounds: { type: 'string' },
    save: { type: 'boolean', default: false },
    quick: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false }
  }
})
const cases = CASES.filter(each => wanted.length === 0 || wanted.includes(nameOf(each)))
if (flags.help || cases.length < wanted.length) {
  console.log(USAGE)
  process.exit(flags.help ? 0 : 1)
}

const rounds = Number(flags.rounds ?? (flags.quick ? 1 : 5))
const collected = cases.map(() => LIBRARIES.map((): Measures[] => []))
for (let round = 0; round < rounds; round++) {
  for (const [index, each] of cases.entries()) {
    // Each round starts with another library, in case the order matters.
    for (let turn = 0; turn < LIBRARIES.length; turn++) {
      const position = (round + turn) % LIBRARIES.length
      const library = LIBRARIES[position]
      const startedAt = performance.now()
      collected[index][position].push(await runCase(library, each))
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1)
      console.error(`${round + 1}/${rounds} ${nameOf(each)} ${library} (${seconds} s)`)
    }
  }
}

const merged = collected.map(
  byLibrary =>
    Object.fromEntries(
      byLibrary.map((measures, position) => [LIBRARIES[position], mergeRounds(measures)])
    ) as CaseResult
)
const results = {
  environment: describeEnvironment(),
  rounds,
  cases: Object.fromEntries(merged.map((result, index) => [nameOf(cases[index]), result]))
}
console.log(renderReport(results, 'en'))
if (!flags.quick) {
  if (wanted.length === 0) await saveResults(results)
  else if (flags.save) await updateResults(results)
}

/** In a new process, so that nothing is left from what was measured before. */
async function runCase(library: LibraryName, each: Case): Promise<Measures> {
  const folder = await mkdtemp(join(tmpdir(), 'argotic-bench-'))
  const storage: Storage | undefined = each.storage && { kind: each.storage, folder }
  const options = JSON.stringify({ ...(flags.quick ? each.quick : each.full), storage })
  try {
    return await runModule<Measures>('worker.ts', [library, each.scenario, options])
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}
