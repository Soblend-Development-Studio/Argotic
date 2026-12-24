import { readFile, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import type { Environment } from './environment.ts'
import type { LibraryName } from './libraries.ts'
import type { Measures } from './scenarios/scenario.ts'
import { median, summarize, type Summary } from './statistics.ts'

const FILE = new URL('results.json', import.meta.url)

/** What each library got in a case, by the name of the measure. */
export type CaseResult = Record<LibraryName, Record<string, Summary | number>>

export interface Results {
  environment: Environment
  rounds: number
  cases: Record<string, CaseResult>
}

/** Joins the operations of every round, and keeps the median of what sums up each of them. */
export function mergeRounds(rounds: readonly Measures[]): Record<string, Summary | number> {
  const merged: Record<string, Summary | number> = {}
  for (const name of Object.keys(rounds[0])) {
    const values = rounds.map(measures => measures[name])
    merged[name] = Array.isArray(values[0]) ? summarize(values.flat()) : median(values as number[])
  }
  return merged
}

export async function readResults(): Promise<Results> {
  return JSON.parse(await readFile(FILE, 'utf8')) as Results
}

export async function saveResults(results: Results): Promise<void> {
  await writeFile(FILE, `${JSON.stringify(results, shorten, 2)}\n`)
}

/** Changes only the cases in `results`. The rest must have been measured in the same conditions. */
export async function updateResults({ environment, rounds, cases }: Results): Promise<void> {
  const previous = await readResults()
  const conditions = { ...environment, date: previous.environment.date }
  if (rounds !== previous.rounds || !isDeepStrictEqual(conditions, previous.environment)) {
    throw new Error('The other cases were measured in other conditions: repeat all of them')
  }
  await saveResults({ ...previous, cases: { ...previous.cases, ...cases } })
}

function shorten(_key: string, value: unknown): unknown {
  return typeof value === 'number' ? Number(value.toPrecision(5)) : value
}
