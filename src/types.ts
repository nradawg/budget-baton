/**
 * Public types and the error family for budget-baton.
 *
 * Every error carries a stable `code` so callers can branch on the failure
 * without matching on prose, and a message written for whoever is reading a
 * stack trace at 3am and has to decide whether the ledger or the caller is
 * wrong.
 */

export type GrantId = string;
export type IdempotencyKey = string;
export type GrantState = 'open' | 'settled';

/** Result of a successful `spend`. Replaying the same key returns this again. */
export interface SpendReceipt {
  readonly grant: GrantId;
  readonly key: IdempotencyKey;
  readonly amount: number;
  readonly availableAfter: number;
  /** True when this came from the operation log rather than a fresh charge. */
  readonly replayed: boolean;
}

/** Terminal record of a grant closing and returning its unused budget. */
export interface Settlement {
  readonly grant: GrantId;
  readonly issuer: GrantId;
  /** The amount escrowed when the grant was issued. */
  readonly granted: number;
  /** What the grant and everything below it actually spent. */
  readonly consumed: number;
  /** granted minus consumed, moved back to the issuer exactly once. */
  readonly returned: number;
  readonly replayed: boolean;
}

/**
 * The thing that crosses the handoff boundary. It names a grant the ledger has
 * already escrowed; it does not itself carry spendable budget.
 */
export interface Envelope {
  readonly ledger: string;
  readonly grant: GrantId;
  readonly issuer: GrantId;
  readonly amount: number;
  readonly checksum: string;
}

/** What `issue` hands back: the new grant plus the envelope to send onward. */
export interface Baton {
  readonly grant: GrantId;
  readonly issuer: GrantId;
  readonly amount: number;
  readonly envelope: Envelope;
  readonly replayed: boolean;
}

export interface GrantReport {
  readonly id: GrantId;
  readonly label: string;
  readonly issuer: GrantId | null;
  readonly state: GrantState;
  readonly granted: number;
  readonly directSpent: number;
  readonly committedToChildren: number;
  readonly available: number;
  readonly children: readonly GrantId[];
}

export interface AuditReport {
  readonly ledger: string;
  readonly cap: number;
  readonly totalSpent: number;
  readonly rootAvailable: number;
  /** Sum of what every open grant below the root still believes it may spend. */
  readonly heldByOpenGrants: number;
  readonly openGrants: number;
  readonly settledGrants: number;
  readonly grants: readonly GrantReport[];
}

export type BudgetErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_ARGUMENT'
  | 'UNKNOWN_GRANT'
  | 'GRANT_CLOSED'
  | 'INSUFFICIENT_BUDGET'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OPEN_CHILDREN'
  | 'INVALID_ENVELOPE'
  | 'LEDGER_CORRUPT';

export class BudgetError extends Error {
  constructor(
    readonly code: BudgetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidAmountError extends BudgetError {
  constructor(message: string) {
    super('INVALID_AMOUNT', message);
  }
}

export class InvalidArgumentError extends BudgetError {
  constructor(message: string) {
    super('INVALID_ARGUMENT', message);
  }
}

export class InvalidEnvelopeError extends BudgetError {
  constructor(message: string) {
    super('INVALID_ENVELOPE', message);
  }
}

export class UnknownGrantError extends BudgetError {
  constructor(
    readonly grant: string,
    message: string,
  ) {
    super('UNKNOWN_GRANT', message);
  }
}

export class GrantClosedError extends BudgetError {
  constructor(
    readonly grant: GrantId,
    message: string,
  ) {
    super('GRANT_CLOSED', message);
  }
}

export class InsufficientBudgetError extends BudgetError {
  constructor(
    readonly grant: GrantId,
    readonly requested: number,
    readonly available: number,
    message: string,
  ) {
    super('INSUFFICIENT_BUDGET', message);
  }
}

export class IdempotencyConflictError extends BudgetError {
  constructor(
    readonly key: IdempotencyKey,
    message: string,
  ) {
    super('IDEMPOTENCY_CONFLICT', message);
  }
}

export class OpenChildrenError extends BudgetError {
  constructor(
    readonly grant: GrantId,
    readonly open: readonly GrantId[],
    message: string,
  ) {
    super('OPEN_CHILDREN', message);
  }
}

/**
 * Raised when the ledger's cached figures disagree with a recomputation from
 * the grant tree. Not a caller error: it means an invariant the whole design
 * rests on has broken, and continuing would produce numbers nobody should act
 * on.
 */
export class LedgerCorruptError extends BudgetError {
  constructor(
    readonly problems: readonly string[],
    message: string,
  ) {
    super('LEDGER_CORRUPT', message);
  }
}
