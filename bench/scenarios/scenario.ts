import type { LibraryName } from '../libraries.ts'

/** A list has a value for each operation. A number sums up the whole run. */
export type Measures = Record<string, number | number[]>

export type Scenario<Options> = (library: LibraryName, options: Options) => Promise<Measures>
