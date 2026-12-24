import { findChild, node, textOf, type BinaryNode } from '../binary/node.ts'
import { ArgoticError, QueryError } from '../errors.ts'
import type { Ask } from './usync.ts'

interface MexResult {
  data?: unknown
  errors?: { message?: string; extensions?: { error_code?: number } }[]
}

/**
 * The newest features have no stanzas of their own: they are GraphQL queries that the server knows
 * by a number. The numbers come from WhatsApp Web, and old ones keep working for a long time.
 */
export async function askMex(ask: Ask, queryId: string, variables: object): Promise<unknown> {
  const response = await ask({
    xmlns: 'w:mex',
    type: 'get',
    content: [node('query', { query_id: queryId }, JSON.stringify({ variables }))]
  })
  return readMex(findChild(response, 'result'))
}

/** Reads the answer to a query, or what the server tells without being asked. */
export function readMex(result: BinaryNode | undefined): unknown {
  let parsed: MexResult
  try {
    parsed = JSON.parse(textOf(result) ?? '') as MexResult
  } catch (cause) {
    throw new ArgoticError('DECODE_FAILED', 'The answer of the server is not JSON', { cause })
  }
  const [error] = parsed.errors ?? []
  if (error) throw new QueryError(error.extensions?.error_code ?? 0, error.message ?? '')
  return parsed.data
}
