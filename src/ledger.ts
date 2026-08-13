import { randomUUID } from 'node:crypto';
import { encodeEnvelope, parseEnvelope, sealEnvelope } from './envelope.js';
import {
  GrantClosedError,
  IdempotencyConflictError,
  InsufficientBudgetError,
  InvalidAmountError,
  InvalidEnvelopeError,
  InvalidArgumentError,
  LedgerCorruptError,
  OpenChildrenError,
  UnknownGrantError,
  type AuditReport,
  type Baton,
  type Envelope,
  type GrantId,
  type GrantReport,
  type GrantState,
  type IdempotencyKey,
  type Settlement,
  type SpendReceipt,
} from './types.js';

export const ROOT: GrantId = 'root';

interface Node {
  id: GrantId;
  label: string;
  issuer: GrantId | null;
  /** Amount escrowed to this grant when it was issued. Never changes. */
  size: number;
  state: GrantState;
  directSpent: number;
  /**
   * What this grant currently owes to the grants it issued.
   *
   * This is a cache of the sum of `contribution` over its children. It is
   * maintained by replacing a child's old contribution with its new one, never
   * by adding a refund delta, because a refund delta applied twice is precisely
   * the overrun this library exists to stop.
   */
  childCommitment: number;
  /**
   * What this grant costs its issuer right now: its full escrow while open, its
   * final consumed total once settled. Storing the value rather than the change
   * is what makes settlement idempotent by construction.
   */
  contribution: number;
  children: GrantId[];
  settlement: Settlement | null;
}

type RecordedOp =
  | { kind: 'issue'; from: GrantId; amount: number; label: string; grant: GrantId }
  | { kind: 'spend'; holder: GrantId; amount: number; receipt: SpendReceipt };

export interface IssueRequest {
  from: GrantId;
  amount: number;
  key: IdempotencyKey;
  label?: string;
}

export interface SpendRequest {
  holder: GrantId;
  amount: number;
  key: IdempotencyKey;
}

export interface LedgerOptions {
  cap: number;
  /** Stable identifier stamped into every envelope. Supply one to make envelopes reproducible across restarts. */
  id?: string;
}

function describe(value: unknown): string {
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  return JSON.stringify(value) ?? String(value);
}

function requireAmount(value: unknown, role: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidAmountError(
      `${role} must be a finite number and received ${describe(value)}. A non finite amount poisons every later comparison, because any check against NaN is false and a budget check that is always false never fires. Pass a real integer count of the unit you meter.`);
  }
  if (!Number.isInteger(value)) {
    throw new InvalidAmountError(
      `${role} must be a whole number and received ${describe(value)}. Budgets here are tracked in the smallest unit you meter (cents, tokens, credits) because fractional accumulation drifts, and a conservation check that drifts cannot tell a rounding artifact from a real overrun. Convert to an integer count first, for example cents instead of dollars.`);
  }
  if (value < 0) {
    throw new InvalidAmountError(
      `${role} must be zero or greater and received ${describe(value)}. A negative amount would create budget out of nothing and quietly raise the cap for everyone below it. If you meant to give budget back, settle the grant instead.`);
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new InvalidAmountError(
      `${role} must be at or below ${Number.MAX_SAFE_INTEGER} and received ${describe(value)}. Past that point integer arithmetic stops being exact, so sums of spends can silently collapse onto the same value and the ledger would report a total that never moves. Meter in a larger unit if you genuinely need numbers this big.`);
  }
  return value;
}

function requireKey(value: unknown): IdempotencyKey {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidArgumentError(
      `An idempotency key must be a non empty string and received ${describe(value)}. Without a key a retry is indistinguishable from a second genuine operation, so the ledger has no way to refuse a duplicate and the duplicate is the failure mode this library is built around. Derive one from the request that caused the operation, for example the message id or job id.`);
  }
  return value;
}

export class BudgetLedger {
  readonly id: string;
  readonly cap: number;

  /**
   * Deliberately `private` rather than `#private`: the audit path and the test
   * suite both need to prove that a corrupted internal figure is caught, and a
   * hard private field cannot be corrupted from outside to demonstrate it.
   */
  private nodes = new Map<GrantId, Node>();
  private ops = new Map<IdempotencyKey, RecordedOp>();
  private counter = 0;

  constructor(options: LedgerOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new InvalidAmountError(
        'A ledger must be constructed with an options object containing a cap. Nothing was supplied, so there is no ceiling to enforce and every spend would be allowed. Pass { cap } in the unit you meter.');
    }
    this.cap = requireAmount(options.cap, 'The ledger cap');
    this.id = options.id ?? randomUUID();
    this.nodes.set(ROOT, {
      id: ROOT,
      label: 'root',
      issuer: null,
      size: this.cap,
      state: 'open',
      directSpent: 0,
      childCommitment: 0,
      contribution: this.cap,
      children: [],
      settlement: null,
    });
  }

  get root(): GrantHandle {
    return new GrantHandle(this, ROOT);
  }

  /** Budget the root itself may still commit. Does not include budget escrowed to open grants. */
  available(grant: GrantId = ROOT): number {
    this.verify();
    const node = this.node(grant);
    return node.state === 'settled' ? 0 : node.size - node.directSpent - node.childCommitment;
  }

  totalSpent(): number {
    this.verify();
    let total = 0;
    for (const node of this.nodes.values()) total += node.directSpent;
    return total;
  }

  report(grant: GrantId): GrantReport {
    this.verify();
    return this.toReport(this.node(grant));
  }

  handle(grant: GrantId): GrantHandle {
    this.verify();
    this.node(grant);
    return new GrantHandle(this, grant);
  }

  /**
   * Escrow `amount` out of the issuer immediately and return a baton naming the
   * new grant.
   *
   * The escrow happens here, not when the receiver first spends, because any gap
   * between handing over the baton and reducing the sender's own remaining is a
   * window where both sides believe they hold the same budget.
   */
  issue(request: IssueRequest): Baton {
    this.verify();
    const from = this.requireOpen(request.from, 'issue a grant');
    const amount = requireAmount(request.amount, 'A grant amount');
    const key = requireKey(request.key);
    const explicitLabel = request.label;
    if (explicitLabel !== undefined && typeof explicitLabel !== 'string') {
      throw new InvalidArgumentError(
        `A grant label must be a string when supplied and received ${describe(explicitLabel)}. The label appears in every error message about this grant, so a non string turns the one line that would explain an overrun into noise. Pass a short human readable name, or omit it.`);
    }

    const recorded = this.ops.get(key);
    if (recorded) {
      // The default label embeds a counter that has already moved on by the time
      // a retry arrives, so an omitted label must not count as a mismatch. Only
      // a label the caller actually chose is part of the operation's identity.
      const labelDiffers = explicitLabel !== undefined && recorded.kind === 'issue' && recorded.label !== explicitLabel;
      if (
        recorded.kind !== 'issue' ||
        recorded.from !== from.id ||
        recorded.amount !== amount ||
        labelDiffers
      ) {
        throw new IdempotencyConflictError(
          key,
          `The idempotency key ${JSON.stringify(key)} was already used for ${this.describeOp(recorded)}, and this call asks to issue ${amount} from ${from.id}. Reusing a key for a different operation would let a retry of one handoff quietly perform a second, different one. Use a fresh key for a new operation, or repeat the original arguments exactly.`);
      }
      const existing = this.node(recorded.grant);
      return this.batonFor(existing, true);
    }

    const availableToIssuer = from.size - from.directSpent - from.childCommitment;
    if (amount > availableToIssuer) {
      throw new InsufficientBudgetError(
        from.id,
        amount,
        availableToIssuer,
        `Grant ${from.id} (${from.label}) was asked to hand off ${amount} but only ${availableToIssuer} of its escrow is uncommitted. Handing off anyway would let the tree below the root commit more than the cap of ${this.cap}, and every individual spend afterwards would still look legal. Settle a grant it already issued to return that budget, or hand off ${availableToIssuer} or less.`);
    }

    this.counter += 1;
    const label = explicitLabel ?? `grant-${this.counter}`;
    const id = `${label}:${randomUUID()}`;
    const child: Node = {
      id,
      label,
      issuer: from.id,
      size: amount,
      state: 'open',
      directSpent: 0,
      childCommitment: 0,
      contribution: amount,
      children: [],
      settlement: null,
    };
    this.nodes.set(id, child);
    from.children.push(id);
    from.childCommitment += amount;
    this.ops.set(key, { kind: 'issue', from: from.id, amount, label, grant: id });

    this.verify();
    return this.batonFor(child, false);
  }

  /**
   * Look up the grant an envelope names. This is deliberately a read: the budget
   * moved when the sender issued, so a second delivery of the same envelope has
   * nothing left to move and returns the same grant rather than a new one.
   */
  adopt(envelope: Envelope | string): GrantHandle {
    this.verify();
    const parsed = parseEnvelope(envelope);
    if (parsed.ledger !== this.id) {
      throw new InvalidEnvelopeError(
        `The envelope for grant ${parsed.grant} was sealed by ledger ${parsed.ledger} but this ledger is ${this.id}. Grant ids are only meaningful inside the ledger that escrowed them, so honouring a foreign envelope would create spendable budget that no cap ever accounted for. Route the envelope to the ledger that issued it.`);
    }

    const node = this.nodes.get(parsed.grant);
    if (!node) {
      throw new UnknownGrantError(
        parsed.grant,
        `The envelope names grant ${parsed.grant}, which this ledger has no record of. A grant that the ledger never escrowed has no budget behind it, so accepting the envelope would hand the receiver an amount nobody deducted from anyone. Check that the envelope was not built by hand and that the sender and receiver share the same ledger instance.`);
    }
    if (node.size !== parsed.amount) {
      throw new InvalidEnvelopeError(
        `The envelope for grant ${parsed.grant} claims ${parsed.amount} but the ledger escrowed ${node.size} for it. The ledger is the authority on how much was actually deducted from the issuer, and trusting the envelope instead is how a receiver ends up spending against a number the sender never reserved. Discard this envelope and ask the sender to reissue.`);
    }
    if (node.state === 'settled') {
      throw new GrantClosedError(
        node.id,
        `Grant ${node.id} (${node.label}) has already settled and returned ${node.settlement?.returned ?? 0} to ${node.issuer}, so this envelope can no longer be adopted. Its unused budget is now counted as available to the issuer, and letting a late delivery reopen it would put the same budget in two places at once. Ask ${node.issuer} to issue a new grant with a new idempotency key.`);
    }
    return new GrantHandle(this, node.id);
  }

  /** Charge `amount` against a grant. Replaying a key returns the original receipt untouched. */
  spend(request: SpendRequest): SpendReceipt {
    this.verify();
    const node = this.requireOpen(request.holder, 'record a spend');
    const amount = requireAmount(request.amount, 'A spend amount');
    const key = requireKey(request.key);

    const recorded = this.ops.get(key);
    if (recorded) {
      if (recorded.kind !== 'spend' || recorded.holder !== node.id || recorded.amount !== amount) {
        throw new IdempotencyConflictError(
          key,
          `The idempotency key ${JSON.stringify(key)} was already used for ${this.describeOp(recorded)}, and this call asks to spend ${amount} against ${node.id}. A key that maps to two different charges cannot protect either of them from being applied twice. Use a fresh key for a new charge, or repeat the original arguments exactly.`);
      }
      return { ...recorded.receipt, replayed: true };
    }

    const availableHere = node.size - node.directSpent - node.childCommitment;
    if (amount > availableHere) {
      throw new InsufficientBudgetError(
        node.id,
        amount,
        availableHere,
        `Grant ${node.id} (${node.label}) was asked to spend ${amount} but only ${availableHere} of its escrow is uncommitted. Its escrow is a hard sublimit, so headroom elsewhere in the tree is not usable here and charging anyway would push total spend past the cap of ${this.cap}. Settle a grant it issued to reclaim budget, ask ${node.issuer ?? 'the ledger owner'} for a further grant, or spend ${availableHere} or less.`);
    }

    node.directSpent += amount;
    const receipt: SpendReceipt = {
      grant: node.id,
      key,
      amount,
      availableAfter: node.size - node.directSpent - node.childCommitment,
      replayed: false,
    };
    this.ops.set(key, { kind: 'spend', holder: node.id, amount, receipt });

    this.verify();
    return receipt;
  }

  /**
   * Close a grant and return whatever it did not consume to its issuer.
   *
   * The refund is derived from the ledger's own escrow figure, never supplied by
   * the returning side, and it is applied by writing the grant's final
   * contribution rather than by adding a credit. Both choices exist so that
   * running this twice changes nothing.
   */
  settle(grant: GrantId): Settlement {
    this.verify();
    const node = this.node(grant);

    if (node.issuer === null) {
      throw new GrantClosedError(
        node.id,
        'The root grant cannot be settled because it has no issuer to return budget to. Settling it would have to invent a destination for the unspent remainder, and an invented destination is budget that appears from nowhere. Settle the grants the root issued instead, or simply stop using the ledger.');
    }

    if (node.state === 'settled') {
      const settlement = node.settlement;
      if (!settlement) {
        throw new LedgerCorruptError(
          [`Grant ${node.id} is marked settled but carries no settlement record.`],
          `Grant ${node.id} is marked settled but has no settlement record, so the ledger cannot say how much it returned. Reporting a number here would be a guess about money that has already moved. This is a bug in budget-baton and the ledger should not be used further.`);
      }
      // A repeat settle is the normal case on any retried return path, so it is
      // answered rather than rejected. Nothing is recomputed and nothing moves.
      return { ...settlement, replayed: true };
    }

    const stillOpen = node.children.filter((childId) => this.node(childId).state === 'open');
    if (stillOpen.length > 0) {
      throw new OpenChildrenError(
        node.id,
        stillOpen,
        `Grant ${node.id} (${node.label}) cannot settle while ${stillOpen.length} grant(s) it issued are still open: ${stillOpen.join(', ')}. Settling now would hand its whole escrow back to ${node.issuer} while those grants still believe they may spend it, which is the same budget counted in two places. Settle ${stillOpen.join(', ')} first, then settle this grant.`);
    }

    const issuer = this.node(node.issuer);
    if (issuer.state === 'settled') {
      throw new LedgerCorruptError(
        [`Grant ${node.id} is open but its issuer ${issuer.id} is already settled.`],
        `Grant ${node.id} is still open but its issuer ${issuer.id} has already settled, so there is nowhere to return the unused budget. Settlement refuses to run while a grant has open children precisely to make this impossible, so reaching it means an invariant broke. This is a bug in budget-baton and the ledger should not be used further.`);
    }

    const consumed = node.directSpent + node.childCommitment;
    // Replace the child's contribution instead of crediting the difference. If
    // this line ever runs a second time the delta is zero, because contribution
    // already equals consumed.
    issuer.childCommitment += consumed - node.contribution;
    node.contribution = consumed;
    node.state = 'settled';

    const settlement: Settlement = {
      grant: node.id,
      issuer: issuer.id,
      granted: node.size,
      consumed,
      returned: node.size - consumed,
      replayed: false,
    };
    node.settlement = settlement;

    this.verify();
    return settlement;
  }

  /**
   * Recompute every cached figure from the grant tree and throw if anything
   * disagrees. Called at the start and end of every operation, so a ledger that
   * has been corrupted refuses to answer questions rather than answering wrongly.
   */
  audit(): AuditReport {
    const problems: string[] = [];
    const grants: GrantReport[] = [];
    let totalSpent = 0;
    let heldByOpenGrants = 0;
    let openGrants = 0;
    let settledGrants = 0;

    for (const node of this.nodes.values()) {
      let childSum = 0;
      for (const childId of node.children) {
        const child = this.nodes.get(childId);
        if (!child) {
          problems.push(`Grant ${node.id} lists child ${childId}, which is not in the ledger.`);
          continue;
        }
        if (child.issuer !== node.id) {
          problems.push(`Grant ${node.id} lists child ${childId}, but that grant names ${String(child.issuer)} as its issuer.`);
        }
        childSum += child.contribution;
      }

      if (childSum !== node.childCommitment) {
        problems.push(`Grant ${node.id} has a cached child commitment of ${node.childCommitment} but its children account for ${childSum}.`);
      }

      const expectedContribution =
        node.state === 'open' ? node.size : node.directSpent + node.childCommitment;
      if (node.issuer !== null && node.contribution !== expectedContribution) {
        problems.push(`Grant ${node.id} reports a contribution of ${node.contribution} to its issuer but should report ${expectedContribution} while ${node.state}.`);
      }

      if (node.directSpent < 0) {
        problems.push(`Grant ${node.id} has a negative direct spend of ${node.directSpent}.`);
      }

      const available = node.size - node.directSpent - node.childCommitment;
      if (available < 0) {
        problems.push(`Grant ${node.id} has committed ${node.directSpent + node.childCommitment} against an escrow of ${node.size}, which is ${-available} more than it holds.`);
      }

      totalSpent += node.directSpent;
      if (node.state === 'open') {
        openGrants += 1;
        if (node.issuer !== null) heldByOpenGrants += available;
      } else {
        settledGrants += 1;
      }

      grants.push(this.toReport(node));
    }

    const root = this.nodes.get(ROOT);
    if (!root) {
      problems.push('The ledger has no root grant.');
    }
    const rootAvailable = root ? root.size - root.directSpent - root.childCommitment : 0;

    // The one identity the whole design rests on: every unit of the cap is
    // either already spent, still free at the root, or escrowed to exactly one
    // open grant. Never two of those at once.
    if (root && totalSpent + rootAvailable + heldByOpenGrants !== this.cap) {
      problems.push(`Conservation failed: ${totalSpent} spent plus ${rootAvailable} free at the root plus ${heldByOpenGrants} held by open grants is ${totalSpent + rootAvailable + heldByOpenGrants}, but the cap is ${this.cap}.`);
    }

    if (problems.length > 0) {
      throw new LedgerCorruptError(
        problems,
        `Ledger ${this.id} failed its own audit with ${problems.length} problem(s): ${problems.join(' ')} These figures are cached sums of the grant tree, so a disagreement means budget has been double counted or lost and no number this ledger reports can be trusted. Stop using this ledger and report the sequence of calls that produced it.`);
    }

    return {
      ledger: this.id,
      cap: this.cap,
      totalSpent,
      rootAvailable,
      heldByOpenGrants,
      openGrants,
      settledGrants,
      grants,
    };
  }

  private verify(): void {
    this.audit();
  }

  private node(grant: GrantId): Node {
    if (typeof grant !== 'string' || grant.length === 0) {
      throw new UnknownGrantError(
        String(grant),
        `A grant id must be a non empty string and received ${describe(grant)}. Without an id the ledger cannot tell which escrow to charge, and charging the wrong one moves budget between siblings without either of them noticing. Pass the id from the Baton that issue returned.`);
    }
    const node = this.nodes.get(grant);
    if (!node) {
      throw new UnknownGrantError(
        grant,
        `Grant ${grant} is not in ledger ${this.id}. Only grants this ledger escrowed have budget behind them, so operating on an unknown id would move budget that was never deducted from anyone. Check that the id came from this ledger and was not truncated or rebuilt by hand.`);
    }
    return node;
  }

  private requireOpen(grant: GrantId, action: string): Node {
    const node = this.node(grant);
    if (node.state === 'settled') {
      const returned = node.settlement?.returned ?? 0;
      throw new GrantClosedError(
        node.id,
        `Grant ${node.id} (${node.label}) settled after consuming ${node.settlement?.consumed ?? 0} and cannot ${action}. Its unused ${returned} is already counted as available to ${node.issuer}, so spending it here would spend budget that has been handed back and offered to somebody else. Ask ${node.issuer} to issue a fresh grant with a new idempotency key.`);
    }
    return node;
  }

  private batonFor(node: Node, replayed: boolean): Baton {
    const issuer = node.issuer;
    if (issuer === null) {
      throw new LedgerCorruptError(
        [`Grant ${node.id} has no issuer but a baton was requested for it.`],
        `A baton was requested for grant ${node.id}, which has no issuer. Only grants that were handed off have an issuer, so the root cannot be packaged into an envelope. This is a bug in budget-baton and the ledger should not be used further.`);
    }
    return {
      grant: node.id,
      issuer,
      amount: node.size,
      envelope: sealEnvelope({
        ledger: this.id,
        grant: node.id,
        issuer,
        amount: node.size,
      }),
      replayed,
    };
  }

  private describeOp(op: RecordedOp): string {
    return op.kind === 'issue'
      ? `issuing ${op.amount} from ${op.from} labelled ${JSON.stringify(op.label)}`
      : `spending ${op.amount} against ${op.holder}`;
  }

  private toReport(node: Node): GrantReport {
    return {
      id: node.id,
      label: node.label,
      issuer: node.issuer,
      state: node.state,
      granted: node.size,
      directSpent: node.directSpent,
      committedToChildren: node.childCommitment,
      available: node.state === 'settled' ? 0 : node.size - node.directSpent - node.childCommitment,
      children: [...node.children],
    };
  }
}

/** Thin facade so the holder of a grant does not have to repeat its id on every call. */
export class GrantHandle {
  constructor(
    private readonly ledger: BudgetLedger,
    readonly id: GrantId,
  ) {}

  available(): number {
    return this.ledger.available(this.id);
  }

  report(): GrantReport {
    return this.ledger.report(this.id);
  }

  issue(request: Omit<IssueRequest, 'from'>): Baton {
    return this.ledger.issue({ ...request, from: this.id });
  }

  spend(request: Omit<SpendRequest, 'holder'>): SpendReceipt {
    return this.ledger.spend({ ...request, holder: this.id });
  }

  settle(): Settlement {
    return this.ledger.settle(this.id);
  }
}

export { encodeEnvelope, parseEnvelope };
