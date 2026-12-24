import type { Socket } from 'node:net'
import type { TestContext } from 'node:test'
import { listen } from './network.ts'

type Reply = string | number | Buffer | null | Reply[] | Error

/**
 * The few commands the Redis store needs, for machines without a Redis server. Set
 * ARGOTIC_TEST_REDIS_URL to run the same tests against a real one.
 */
export async function startRedis(context: TestContext): Promise<string> {
  const hashes = new Map<string, Map<string, Buffer>>()
  const sets = new Map<string, Set<string>>()

  const run = (command: string, [key, ...rest]: Buffer[]): Reply => {
    const name = key?.toString()
    switch (command) {
      case 'HSET': {
        const hash = hashes.get(name) ?? new Map<string, Buffer>()
        for (let index = 0; index < rest.length; index += 2) {
          hash.set(rest[index].toString(), rest[index + 1])
        }
        hashes.set(name, hash)
        return rest.length / 2
      }
      case 'HDEL':
        return rest.filter(field => hashes.get(name)?.delete(field.toString())).length
      case 'HMGET':
        return rest.map(field => hashes.get(name)?.get(field.toString()) ?? null)
      case 'HGETALL':
        return [...(hashes.get(name) ?? [])].flatMap(([field, value]) => [
          Buffer.from(field),
          value
        ])
      case 'DEL':
        return [key, ...rest].filter(target => hashes.delete(target.toString())).length
      case 'SADD':
        sets.set(name, (sets.get(name) ?? new Set()).add(rest[0].toString()))
        return 1
      case 'SREM':
        return sets.get(name)?.delete(rest[0].toString()) ? 1 : 0
      case 'SMEMBERS':
        return [...(sets.get(name) ?? [])].map(member => Buffer.from(member))
      case 'INFO':
        return Buffer.from('redis_version:7.0.0\r\nloading:0\r\n')
      case 'QUIT':
      case 'CLIENT':
      case 'SELECT':
        return 'OK'
      default:
        return new Error(`ERR unknown command '${command}'`)
    }
  }

  const { port } = await listen(context, socket => serve(socket, run))
  return `redis://127.0.0.1:${port}`
}

function serve(socket: Socket, run: (command: string, parameters: Buffer[]) => Reply): void {
  let pending = Buffer.alloc(0)
  let queued: [string, Buffer[]][] | undefined
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk])
    for (;;) {
      const parsed = parseCommand(pending)
      if (!parsed) return
      pending = pending.subarray(parsed.size)
      const [name, ...parameters] = parsed.parts
      const command = name.toString().toUpperCase()
      if (command === 'MULTI') {
        queued = []
        socket.write('+OK\r\n')
      } else if (command === 'EXEC') {
        socket.write(encode(queued!.map(([queuedCommand, args]) => run(queuedCommand, args))))
        queued = undefined
      } else if (queued) {
        queued.push([command, parameters])
        socket.write('+QUEUED\r\n')
      } else {
        socket.write(encode(run(command, parameters)))
      }
    }
  })
}

function parseCommand(data: Buffer): { parts: Buffer[]; size: number } | undefined {
  let position = 0
  const readLine = (): string | undefined => {
    const end = data.indexOf('\r\n', position)
    if (end === -1) return undefined
    const line = data.toString('latin1', position, end)
    position = end + 2
    return line
  }
  const count = readLine()
  if (count === undefined) return undefined
  const parts: Buffer[] = []
  for (let index = 0; index < Number(count.slice(1)); index++) {
    const length = readLine()
    if (length === undefined) return undefined
    const end = position + Number(length.slice(1))
    if (end + 2 > data.length) return undefined
    parts.push(Buffer.from(data.subarray(position, end)))
    position = end + 2
  }
  return { parts, size: position }
}

function encode(reply: Reply): Buffer {
  if (reply === null) return Buffer.from('$-1\r\n')
  if (typeof reply === 'string') return Buffer.from(`+${reply}\r\n`)
  if (typeof reply === 'number') return Buffer.from(`:${reply}\r\n`)
  if (reply instanceof Error) return Buffer.from(`-${reply.message}\r\n`)
  if (Buffer.isBuffer(reply)) {
    return Buffer.concat([Buffer.from(`$${reply.length}\r\n`), reply, Buffer.from('\r\n')])
  }
  return Buffer.concat([Buffer.from(`*${reply.length}\r\n`), ...reply.map(encode)])
}
