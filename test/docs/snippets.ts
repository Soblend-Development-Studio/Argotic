import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ROOT = join(import.meta.dirname, '../..')

export const DOCUMENTS = ['README.md', 'README.es.md', 'docs/guide.md', 'docs/guia.md'] as const

/** Code that a document shows. */
export interface Snippet {
  /** The document and the line where the code starts. */
  origin: string
  language: 'js' | 'ts'
  code: string
}

export async function readSnippets(document: string): Promise<Snippet[]> {
  const text = (await readFile(join(ROOT, document), 'utf8')).replaceAll('\r\n', '\n')
  return Array.from(
    text.matchAll(/^```(js|ts)\n(.*?)^```$/gms),
    ({ 1: language, 2: code, index }) => {
      const line = text.slice(0, index).split('\n').length + 1
      return { origin: `${document}:${line}`, language: language as Snippet['language'], code }
    }
  )
}
