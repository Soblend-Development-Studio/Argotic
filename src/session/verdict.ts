import { findChild, type BinaryNode } from '../binary/node.ts'
import { ArgoticError, BannedError } from '../errors.ts'

/** Why a connection ended and what to do about it. */
export interface Verdict {
  /** Undefined when we closed it ourselves. */
  error: ArgoticError | undefined
  /** With `reroute`, the server has just said a better way to reach it. */
  retry: 'later' | 'never' | 'now' | 'reroute'
}

const TEMPORARY_BANS: Record<string, string> = {
  101: 'too many messages to people who do not have this number in their contacts',
  102: 'too many people blocked this number',
  103: 'too many groups with people who do not have this number in their contacts',
  104: 'the same message to too many people',
  106: 'too many messages to a broadcast list'
}

/** The server refused the login. */
export function judgeFailure({ attrs }: BinaryNode): Verdict {
  const { reason, code, expire, message } = attrs
  switch (reason) {
    case '401':
      return never('LOGGED_OUT', 'The phone unlinked this device')
    case '402': {
      const expiresAt = expire ? new Date(Date.now() + Number(expire) * 1000) : undefined
      const why = TEMPORARY_BANS[code ?? ''] ?? `code ${code}`
      return { retry: 'never', error: new BannedError(`Temporary ban: ${why}`, expiresAt) }
    }
    case '403':
      return { retry: 'never', error: new BannedError('The account is locked') }
    case '405':
      return never('CLIENT_OUTDATED', 'WhatsApp no longer accepts this version of WhatsApp Web')
    case '406':
      return { retry: 'never', error: new BannedError('The account is banned') }
    case '500':
    case '501':
    case '503':
      return later(`The server is not available (${reason})`)
    default:
      return never('CONNECTION_FAILED', `The server refused the login: ${reason} ${message ?? ''}`)
  }
}

/** The server is about to close a stream that was open. */
export function judgeStreamError(stanza: BinaryNode): Verdict {
  const { code } = stanza.attrs
  const conflict = findChild(stanza, 'conflict')?.attrs.type
  if (conflict === 'replaced') {
    return never('SESSION_REPLACED', 'Another connection is using the same session')
  }
  if (conflict === 'device_removed' || code === '516') {
    return never('LOGGED_OUT', 'The phone unlinked this device')
  }
  // Sent after pairing, to log in with the new credentials.
  if (code === '515') return { retry: 'now', error: undefined }
  return later(`The server closed the stream (${code ?? 'without a code'})`)
}

function never(code: ArgoticError['code'], message: string): Verdict {
  return { retry: 'never', error: new ArgoticError(code, message.trimEnd()) }
}

function later(message: string): Verdict {
  return { retry: 'later', error: new ArgoticError('CONNECTION_CLOSED', message) }
}
