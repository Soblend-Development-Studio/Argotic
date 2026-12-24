import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { format } from 'node:util'
import { MockServer, type MockPhone } from '../../src/testing/index.ts'
import { jpeg, mp4, voice, webp } from '../support/files.ts'
import { installed } from './installed.ts'
import { ROOT, type Snippet } from './snippets.ts'

const INSTALLED = pathToFileURL(join(import.meta.dirname, 'installed.ts')).href

/** Files that the documents send as if the reader had them. */
const SAMPLES = {
  'avatar.jpg': jpeg(640, 640),
  'invoice.pdf': Buffer.from('%PDF-1.7\n'),
  'photo.jpg': jpeg(1280, 720),
  'sticker.webp': webp(512, 512),
  'video.mp4': mp4({ seconds: 3, width: 640, height: 360 }),
  'voice.ogg': voice(Array<number>(150).fill(90))
}

/** A project of somebody who has installed Argotic, in a world without WhatsApp. */
export interface Sandbox {
  /** Where the code runs. */
  folder: string
  server: MockServer
  /** Who links the bots to their account. */
  owner: MockPhone
  ana: MockPhone
  /** What the code writes in the console. */
  output: string[]
  run(snippet: Pick<Snippet, 'code' | 'language'>): Promise<void>
}

export async function openSandbox(context: TestContext): Promise<Sandbox> {
  const folder = await mkdtemp(join(tmpdir(), 'argotic-docs-'))
  await install(folder)
  for (const [name, content] of Object.entries(SAMPLES))
    await writeFile(join(folder, name), content)
  const server = await MockServer.start()
  const owner = server.phone('5215550000001', { name: 'Tienda' })
  const ana = server.phone('5215550000002', { name: 'Ana' })
  const output: string[] = []
  for (const method of ['error', 'log', 'warn'] as const) {
    context.mock.method(console, method, (...args: unknown[]) => output.push(format(...args)))
  }
  Object.assign(installed, { server, errors: [] })
  installed.onQr = text => void owner.scan(text)

  const previous = process.cwd()
  process.chdir(folder)
  context.after(async () => {
    const { clients, databases } = installed
    Object.assign(installed, { clients: [], databases: [] })
    process.emit('SIGINT')
    await Promise.all(clients.map(client => client.close()))
    // The last one goes first: what a store has inside was opened before the store.
    for (const database of databases.toReversed()) await database.close()
    await server.stop()
    process.chdir(previous)
    await rm(folder, { recursive: true, force: true })
  })

  let count = 0
  async function run({ code, language }: Pick<Snippet, 'code' | 'language'>): Promise<void> {
    const path = join(folder, `example-${++count}.${language === 'ts' ? 'mts' : 'mjs'}`)
    await writeFile(path, code)
    await import(pathToFileURL(path).href)
  }
  return { folder, server, owner, ana, output, run }
}

/** Creates the packages that `npm install` would leave, with the source code of this project. */
async function install(folder: string): Promise<void> {
  const packages = join(folder, 'node_modules')
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as {
    exports: Record<string, { default: string } | string>
  }
  const exports: Record<string, string> = {}
  for (const [name, target] of Object.entries(manifest.exports)) {
    if (typeof target === 'string') continue
    const path = target.default.replace('./dist/', './')
    const source = pathToFileURL(join(ROOT, 'src', path.replace(/js$/, 'ts'))).href
    const lines = [`export * from '${source}'`]
    if (name === '.') lines.push(`export { Client, SessionManager } from '${INSTALLED}'`)
    const [, store] = /^\.\/store\/(\w+)$/.exec(name) ?? []
    if (store) lines.push(`export { ${store}Store } from '${INSTALLED}'`)
    await write(join(packages, 'argotic', path), lines.join('\n'))
    exports[name] = path
  }
  await write(
    join(packages, 'argotic/package.json'),
    JSON.stringify({ name: 'argotic', type: 'module', exports })
  )
  // Not a dependency of this project: what matters is what is done with its result.
  await write(
    join(packages, 'sharp/index.mjs'),
    `const image = { resize: () => image, jpeg: () => image, toBuffer: async () => Buffer.alloc(500) }
     export default () => image`
  )
  await write(join(packages, 'sharp/package.json'), '{ "exports": "./index.mjs" }')
  for (const name of ['baileys', 'better-sqlite3', 'ioredis', 'pg']) {
    await symlink(join(ROOT, 'node_modules', name), join(packages, name), 'junction')
  }
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}
