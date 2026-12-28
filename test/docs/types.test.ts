import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'
import { DOCUMENTS, ROOT, readSnippets } from './snippets.ts'

/** What the documents take for granted. */
const GLOBALS = `
import type { Client, Message } from 'argotic'

declare global {
  const client: Client
  const message: Message
  const group: string
}
`

function readOptions(): ts.CompilerOptions {
  const path = join(ROOT, 'tsconfig.json')
  const config: unknown = ts.readConfigFile(path, file => ts.sys.readFile(file)).config
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT)
  return { ...options, moduleDetection: ts.ModuleDetectionKind.Force, noUnusedLocals: false }
}

test('the code of the documents has correct types', async () => {
  const snippets = await Promise.all(DOCUMENTS.map(readSnippets))
  const files = new Map([[join(ROOT, 'test/docs/globals.d.ts'), GLOBALS]])
  for (const { code, origin } of snippets.flat()) {
    files.set(join(ROOT, 'test/docs', `${origin.replace(/[/:]/g, '-')}.ts`), code)
  }
  const contentOf = (path: string) => files.get(join(path))
  const host = ts.createCompilerHost(readOptions())
  const { fileExists, getSourceFile, readFile } = host
  host.fileExists = path => contentOf(path) !== undefined || fileExists(path)
  host.readFile = path => contentOf(path) ?? readFile(path)
  host.getSourceFile = (path, version, ...rest) => {
    const code = contentOf(path)
    return code === undefined
      ? getSourceFile(path, version, ...rest)
      : ts.createSourceFile(path, code, version)
  }
  const program = ts.createProgram([...files.keys()], readOptions(), host)
  const problems = [...files.keys()].flatMap(path => {
    const file = program.getSourceFile(path)
    return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
  })
  assert.equal(ts.formatDiagnostics(problems, host), '')
})
