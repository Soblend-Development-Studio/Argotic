import type { MediaDetails } from '../file.ts'

/** What a parser wants next: some bytes, or to jump over some that it does not need. */
export interface Step {
  take: number
  skip: number
}

/**
 * Reads a format asking for the bytes one step at a time, so the file never has to be complete in
 * memory. It receives undefined when the file ends before giving what it asked for.
 */
export type Parser = Generator<Step, MediaDetails, Buffer | undefined>

export function take(bytes: number): Step {
  return { take: bytes, skip: 0 }
}

export function skip(bytes: number): Step {
  return { take: 0, skip: bytes }
}
