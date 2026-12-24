import { SERVER_JID } from '../binary/jid.ts'
import { findChild, node, type BinaryNode, type NodeContent } from '../binary/node.ts'
import { randomBytes } from '../crypto/primitives.ts'
import { ArgoticError, QueryError } from '../errors.ts'

export interface Query {
  xmlns: string
  type: 'get' | 'set'
  content?: NodeContent
  to?: string
  target?: string
  timeoutMs?: number
  /**
   * A change that does no harm if it is made twice.
   * @internal
   */
  repeatable?: boolean
}

interface PendingQuery {
  resolve(response: BinaryNode): void
  reject(error: ArgoticError): void
  timer: NodeJS.Timeout
}

/** Matches the answers of the server with the requests that are waiting for them. */
export class Queries {
  private readonly defaultTimeoutMs: number
  private readonly pending = new Map<string, PendingQuery>()
  private readonly prefix = `${randomBytes(2).readUInt16BE()}.${randomBytes(2).readUInt16BE()}-`
  private counter = 0

  constructor(defaultTimeoutMs: number) {
    this.defaultTimeoutMs = defaultTimeoutMs
  }

  nextId(): string {
    return this.prefix + ++this.counter
  }

  /** `send` must throw if the request cannot leave. */
  request(query: Query, send: (request: BinaryNode) => void): Promise<BinaryNode> {
    const id = this.nextId()
    const { xmlns, type, to = SERVER_JID, target, content } = query
    const response = this.expect(id, query.timeoutMs)
    try {
      send(node('iq', { id, xmlns, type, to, target }, content))
    } catch (error) {
      this.take(id)?.reject(error as ArgoticError)
    }
    return response
  }

  /** Waits for a stanza that answers to `id`, which may be an `iq` or an `ack`. */
  expect(id: string, timeoutMs = this.defaultTimeoutMs): Promise<BinaryNode> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.take(id)
        reject(new ArgoticError('QUERY_TIMEOUT', `No answer from the server in ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  /** Returns whether somebody was waiting for the stanza. */
  answer(response: BinaryNode): boolean {
    const query = this.take(response.attrs.id)
    if (!query) return false
    if (response.tag === 'iq' && response.attrs.type === 'error') {
      query.reject(readError(response))
    } else {
      query.resolve(response)
    }
    return true
  }

  rejectAll(error: ArgoticError): void {
    const queries = [...this.pending.keys()].map(id => this.take(id)!)
    for (const query of queries) query.reject(error)
  }

  private take(id: string | undefined): PendingQuery | undefined {
    if (id === undefined) return undefined
    const query = this.pending.get(id)
    if (query) {
      clearTimeout(query.timer)
      this.pending.delete(id)
    }
    return query
  }
}

/** Reads the `<error>` that comes instead of what was asked. */
export function readError(answer: BinaryNode): QueryError {
  const { code, text, backoff } = findChild(answer, 'error')?.attrs ?? {}
  const retryAfterMs = backoff ? Number(backoff) * 1000 : undefined
  return new QueryError(Number(code ?? 0), text ?? '', { retryAfterMs })
}
