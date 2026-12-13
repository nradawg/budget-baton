/**
 * budget-baton: hand a spend budget across a delegation boundary without ever
 * letting the sender and the receiver both hold the same remainder.
 *
 * The obvious implementation passes the remaining budget R along with the work
 * and leaves the sender's own remaining at R. Both sides now check every spend
 * against R, both checks pass, and the tree spends 2R.
 *
 * The disciplined version deducts a reservation at handoff time and gets that
 * case right, then loses it on the way back: the child reports its unused
 * budget, the parent credits it, and a retried return credits the same refund a
 * second time. The ledger reports headroom that does not exist, every later
 * spend passes its check, and the overrun shows up as a provider bill.
 *
 * This module escrows at handoff, derives the refund from its own records
 * rather than from the returning side, and applies settlement by writing the
 * grant's final cost instead of adding a credit. Running the return path twice
 * is then arithmetically a no op rather than a bookkeeping convention.
 */

export { BudgetLedger, GrantHandle, ROOT } from './ledger.js';
export type { IssueRequest, LedgerOptions, SpendRequest } from './ledger.js';

export { decodeEnvelope, encodeEnvelope, parseEnvelope, sealEnvelope, verifyEnvelope } from './envelope.js';

export {
  BudgetError,
  GrantClosedError,
  IdempotencyConflictError,
  InsufficientBudgetError,
  InvalidAmountError,
  InvalidEnvelopeError,
  InvalidArgumentError,
  LedgerCorruptError,
  OpenChildrenError,
  UnknownGrantError,
} from './types.js';

export type {
  AuditReport,
  Baton,
  BudgetErrorCode,
  Envelope,
  GrantId,
  GrantReport,
  GrantState,
  IdempotencyKey,
  Settlement,
  SpendReceipt,
} from './types.js';

import { BudgetLedger, type LedgerOptions } from './ledger.js';

/** Convenience constructor so the common case reads as one line. */
export function openBudget(options: LedgerOptions): BudgetLedger {
  return new BudgetLedger(options);
}

export { costOf, meteredCall, usageFrom } from './usage.js';
export type { MeteredCallRequest, MeteredCallResult, TokenRates, TokenUsage, UsageSource } from './usage.js';
