import { readFile, writeFile } from 'node:fs/promises'
import { format } from 'prettier'
import { renderReport, renderSummary } from './report.ts'
import { readResults } from './results.ts'

const START = '<!-- benchmarks -->'
const END = '<!-- /benchmarks -->'

const results = await readResults()
await replaceTables('README.md', renderSummary(results, 'en'))
await replaceTables('README.es.md', renderSummary(results, 'es'))
await replaceTables('docs/benchmarks.md', renderReport(results, 'es'))

/** Puts the last results in a document, between its two marks. */
async function replaceTables(path: string, tables: string): Promise<void> {
  const url = new URL(`../${path}`, import.meta.url)
  const text = await readFile(url, 'utf8')
  const start = text.indexOf(START)
  const end = text.indexOf(END)
  if (start < 0 || end < start) throw new Error(`${path} has no place for the results`)
  const aligned = await format(tables, { parser: 'markdown' })
  await writeFile(url, `${text.slice(0, start)}${START}\n\n${aligned}\n${text.slice(end)}`)
}
