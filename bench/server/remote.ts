import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import type { OperationName, Operations, Response } from './operations.ts'

type Result<Name extends OperationName> = Awaited<ReturnType<Operations[Name]>>

/** The simulated server, in a process of its own so that its work is not measured. */
export class RemoteServer {
  readonly url: string
  readonly rootKey: Buffer
  private readonly process: ChildProcess
  private readonly pending: Map<number, PromiseWithResolvers<unknown>>

  private constructor(
    process: ChildProcess,
    pending: Map<number, PromiseWithResolvers<unknown>>,
    { url, rootKey }: Result<'describe'>
  ) {
    this.process = process
    this.pending = pending
    this.url = url
    this.rootKey = Buffer.from(rootKey, 'base64')
  }

  static async start(): Promise<RemoteServer> {
    const child = fork(new URL('main.ts', import.meta.url), { execArgv: [] })
    await once(child, 'message')
    const pending = new Map<number, PromiseWithResolvers<unknown>>()
    child.on('message', ({ id, result, error }: Response) => {
      const waiting = pending.get(id)
      pending.delete(id)
      if (error === undefined) waiting?.resolve(result)
      else waiting?.reject(new Error(`In the server: ${error}`))
    })
    return new RemoteServer(child, pending, await request(child, pending, 'describe'))
  }

  ask<Name extends OperationName>(
    name: Name,
    ...args: Parameters<Operations[Name]>
  ): Promise<Result<Name>> {
    return request(this.process, this.pending, name, ...args)
  }

  async stop(): Promise<void> {
    this.process.disconnect()
    await once(this.process, 'exit')
  }
}

let lastId = 0

function request<Name extends OperationName>(
  child: ChildProcess,
  pending: Map<number, PromiseWithResolvers<unknown>>,
  name: Name,
  ...args: Parameters<Operations[Name]>
): Promise<Result<Name>> {
  const id = ++lastId
  const answer = Promise.withResolvers<unknown>()
  pending.set(id, answer)
  child.send({ id, name, args })
  return answer.promise as Promise<Result<Name>>
}
