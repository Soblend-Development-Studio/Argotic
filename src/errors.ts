/** Every failure Argotic can report. Codes are stable; messages are not. */
export type ErrorCode =
  | 'APP_STATE_FAILED'
  | 'BANNED'
  | 'CLIENT_OUTDATED'
  | 'CONNECTION_CLOSED'
  | 'CONNECTION_FAILED'
  | 'CONNECTION_TIMEOUT'
  | 'DECODE_FAILED'
  | 'DECRYPT_FAILED'
  | 'HANDSHAKE_FAILED'
  | 'INVALID_ARGUMENT'
  | 'LOGGED_OUT'
  | 'MEDIA_FAILED'
  | 'NOT_ON_WHATSAPP'
  | 'NOT_PAIRED'
  | 'PAIRING_FAILED'
  | 'PLUGIN_FAILED'
  | 'QUERY_FAILED'
  | 'QUERY_TIMEOUT'
  | 'QUEUE_FULL'
  | 'SEND_FAILED'
  | 'SESSION_REPLACED'
  | 'STORE_FAILED'

export interface ErrorOptions {
  cause?: unknown
}

export class ArgoticError extends Error {
  override readonly name: string = 'ArgoticError'
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
  }
}

/** The server answered a query with an error. */
export class QueryError extends ArgoticError {
  override readonly name = 'QueryError'
  /** HTTP-like status sent by the server, for example 403 or 404. */
  readonly status: number
  /** How long the server asks to wait before trying again. */
  readonly retryAfterMs: number | undefined

  constructor(status: number, text: string, options?: ErrorOptions & { retryAfterMs?: number }) {
    super('QUERY_FAILED', `Server answered ${status}${text ? `: ${text}` : ''}`, options)
    this.status = status
    this.retryAfterMs = options?.retryAfterMs
  }
}

/** WhatsApp does not let the account connect. */
export class BannedError extends ArgoticError {
  override readonly name = 'BannedError'
  /** When a temporary ban ends. Undefined if WhatsApp did not say. */
  readonly expiresAt: Date | undefined

  constructor(message: string, expiresAt?: Date) {
    super('BANNED', message)
    this.expiresAt = expiresAt
  }
}

/** `unsupported` is a kind of encryption that is only used with the assistants of Meta. */
export type DecryptFailure =
  | 'bad-mac'
  | 'duplicate'
  | 'malformed'
  | 'no-prekey'
  | 'no-sender-key'
  | 'no-session'
  | 'too-far-ahead'
  | 'unsupported'

export class DecryptError extends ArgoticError {
  override readonly name = 'DecryptError'
  readonly reason: DecryptFailure

  constructor(reason: DecryptFailure, message: string, options?: ErrorOptions) {
    super('DECRYPT_FAILED', message, options)
    this.reason = reason
  }
}

/**
 * - `corrupt`: what arrived is not what was sent.
 * - `expired`: the servers do not have the file any more.
 * - `rejected`: the servers do not accept the file.
 * - `unreachable`: no server could be reached, or it stopped answering.
 */
export type MediaFailure = 'corrupt' | 'expired' | 'rejected' | 'unreachable'

/** A file could not be uploaded or downloaded. */
export class MediaError extends ArgoticError {
  override readonly name = 'MediaError'
  readonly reason: MediaFailure
  /** HTTP status, if a server answered. */
  readonly status: number | undefined

  constructor(reason: MediaFailure, message: string, options?: ErrorOptions & { status?: number }) {
    super('MEDIA_FAILED', message, options)
    this.reason = reason
    this.status = options?.status
  }
}
