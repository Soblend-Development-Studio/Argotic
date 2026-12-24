import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, readFile, readdir } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { jpeg } from '../support/files.ts'
import { until } from '../support/session.ts'
import { installed } from './installed.ts'
import { openSandbox, type Sandbox } from './sandbox.ts'
import { ROOT } from './snippets.ts'

const run = promisify(execFile)

async function openExamples(context: TestContext): Promise<Sandbox> {
  const sandbox = await openSandbox(context)
  await cp(join(ROOT, 'examples'), sandbox.folder, { recursive: true })
  return sandbox
}

function start({ folder }: Sandbox, file: string): Promise<unknown> {
  return import(pathToFileURL(join(folder, file)).href)
}

async function findFreePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  return port
}

test('the bot takes orders, and its tests pass', async context => {
  const sandbox = await openExamples(context)
  const { ana, folder, owner } = sandbox
  await start(sandbox, 'bot/main.ts')
  await ana.send(owner, '!menu')
  assert.match((await ana.next('message')).text!, /^1\. Margherita\n2\./)
  await ana.send(owner, '!order 2')
  assert.equal((await ana.next('message')).text, 'We are on it: Pepperoni')

  const env = { ...process.env, NODE_TEST_CONTEXT: undefined }
  const args = ['--test', '--test-reporter=tap', 'bot/bot.test.ts']
  const { stdout } = await run(process.execPath, args, { cwd: folder, env })
  assert.match(stdout, /^# pass 2$/m)
  assert.deepEqual(installed.errors, [])
})

test('the archive keeps texts, files and what was there before', async context => {
  const sandbox = await openExamples(context)
  const { ana, folder, owner } = sandbox
  await ana.send(owner, 'antes de vincular')
  await start(sandbox, 'archive.ts')
  await ana.send(owner, 'después')
  const photo = jpeg(640, 480)
  await ana.send(owner, { image: photo, caption: 'una foto' })

  const chat = join(folder, 'archive', ana.jid)
  const read = async () => (await readFile(join(chat, 'messages.jsonl'), 'utf8')).trim().split('\n')
  let lines: string[] = []
  while (lines.length < 3) lines = await read().catch(() => [])
  const entries = lines.map(line => JSON.parse(line) as { text: string; file?: string })
  assert.deepEqual(entries.map(({ text }) => text).sort(), [
    'antes de vincular',
    'después',
    'una foto'
  ])
  const { file } = entries.find(({ text }) => text === 'una foto')!
  assert.deepEqual(await readFile(join(chat, file!)), photo)
  assert.equal((await readdir(chat)).length, 2)
  assert.deepEqual(installed.errors, [])
})

test('the gateway links accounts and sends messages over HTTP', async context => {
  const sandbox = await openExamples(context)
  const { ana, output, owner } = sandbox
  installed.onQr = () => undefined
  const port = await findFreePort()
  process.env.PORT = String(port)
  context.after(() => delete process.env.PORT)
  await start(sandbox, 'gateway.ts')

  const call = async (path: string, body?: object) => {
    const options = body && { method: 'POST', body: JSON.stringify(body) }
    const response = await fetch(`http://127.0.0.1:${port}/${path}`, options)
    return { status: response.status, text: await response.text() }
  }
  const linking = await call('shop/code', { phone: owner.number })
  await owner.enterCode((JSON.parse(linking.text) as { code: string }).code)
  await until(() => output.includes('shop open'))

  const order = { to: ana.number, text: 'Va en camino', key: 'order-1' }
  const sent = await Promise.all([call('shop/messages', order), call('shop/messages', order)])
  assert.equal(sent[0].status, 200)
  assert.equal(sent[0].text, sent[1].text)
  assert.equal((await ana.next('message')).text, 'Va en camino')
  assert.deepEqual(await call('shop/messages', { ...order, to: '5219999999', key: 'order-2' }), {
    status: 422,
    text: '{"error":"NOT_ON_WHATSAPP"}'
  })
  assert.equal((await call('other/messages', order)).status, 404)
  const metrics = await call('metrics')
  assert.match(metrics.text, /^argotic_messages_sent_total\{session="shop"\} 1$/m)
})
