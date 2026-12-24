import { randomUUID } from 'node:crypto'
import { childrenOf, findChild, node, type BinaryNode } from '../binary/node.ts'
import type { Query } from './queries.ts'

export type Ask = (query: Query) => Promise<BinaryNode>

export interface UsyncRequest {
  mode: 'full' | 'query'
  context: 'background' | 'interactive' | 'message'
  /** What to know about each user. */
  protocols: BinaryNode[]
  users: BinaryNode[]
}

/** Asks about several users in one round trip. Each answer has one child per protocol. */
export async function usync(ask: Ask, request: UsyncRequest): Promise<readonly BinaryNode[]> {
  const { mode, context, protocols, users } = request
  const response = await ask({
    xmlns: 'usync',
    type: 'get',
    content: [
      node('usync', { sid: randomUUID(), mode, last: 'true', index: '0', context }, [
        node('query', {}, protocols),
        node('list', {}, users)
      ])
    ]
  })
  return childrenOf(findChild(findChild(response, 'usync'), 'list'))
}
