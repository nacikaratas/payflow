export type DomainErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_TRANSITION'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'PSP_UNAVAILABLE'
  | 'PSP_DECLINED';

/** Base class for every business-rule violation. The HTTP layer maps `code` to a status. */
export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/** A PSP could not be reached or timed out. Technical failure => eligible for failover. */
export class PspUnavailableError extends Error {
  constructor(
    readonly psp: string,
    message: string,
  ) {
    super(message);
    this.name = 'PspUnavailableError';
  }
}
