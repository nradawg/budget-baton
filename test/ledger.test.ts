import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  GrantClosedError,
  IdempotencyConflictError,
  InsufficientBudgetError,
  InvalidAmountError,
  InvalidArgumentError,
  ROOT,
  UnknownGrantError,
  openBudget,
} from '../src/index.js';

function ledger(cap: number): BudgetLedger {
  return openBudget({ cap });
}

describe('construction', () => {
  it('refuses a ledger with no options', () => {
    expect(() => new BudgetLedger(undefined as never)).toThrow(InvalidAmountError);
  });

  it('refuses a fractional cap and explains why whole units are required', () => {
    expect(() => ledger(10.5)).toThrow(/whole number/);
  });

  it('refuses a NaN cap', () => {
    expect(() => ledger(Number.NaN)).toThrow(/finite/);
  });

  it('refuses an infinite cap', () => {
    expect(() => ledger(Number.POSITIVE_INFINITY)).toThrow(InvalidAmountError);
  });

  it('refuses a negative cap', () => {
    expect(() => ledger(-1)).toThrow(/zero or greater/);
  });

  it('refuses a cap beyond exact integer arithmetic', () => {
    expect(() => ledger(Number.MAX_SAFE_INTEGER + 10)).toThrow(InvalidAmountError);
  });

  it('starts with the whole cap available at the root', () => {
    expect(ledger(5_000).available()).toBe(5_000);
  });

  it('allows a cap of zero and then refuses every spend', () => {
    const l = ledger(0);
    expect(l.available()).toBe(0);
    expect(() => l.root.spend({ amount: 1, key: 'a' })).toThrow(InsufficientBudgetError);
  });

  it('accepts a supplied ledger id so envelopes are reproducible', () => {
    expect(openBudget({ cap: 10, id: 'fixed' }).id).toBe('fixed');
  });
});

describe('issue escrows at handoff time', () => {
  it('reduces the issuer immediately, before the receiver spends anything', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 400, key: 'h1' });
    expect(l.available()).toBe(600);
  });

  it('leaves the issuer at zero when it hands off everything', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 1_000, key: 'h1' });
    expect(l.available()).toBe(0);
  });

  it('refuses a handoff larger than the issuer holds and names both numbers', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 900, key: 'h1' });
    try {
      l.root.issue({ amount: 200, key: 'h2' });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(InsufficientBudgetError);
      const budgetError = error as InsufficientBudgetError;
      expect(budgetError.requested).toBe(200);
      expect(budgetError.available).toBe(100);
      expect(budgetError.message).toContain('100');
    }
  });

  it('allows a zero amount grant but funds nothing with it', () => {
    const l = ledger(100);
    const baton = l.root.issue({ amount: 0, key: 'h1' });
    const child = l.adopt(baton.envelope);
    expect(child.available()).toBe(0);
    expect(() => child.spend({ amount: 1, key: 's1' })).toThrow(InsufficientBudgetError);
  });

  it('refuses a fractional grant amount', () => {
    const l = ledger(100);
    expect(() => l.root.issue({ amount: 2.5, key: 'h1' })).toThrow(/whole number/);
  });

  it('refuses a negative grant amount rather than treating it as a refund', () => {
    const l = ledger(100);
    expect(() => l.root.issue({ amount: -5, key: 'h1' })).toThrow(/settle the grant instead/);
  });

  it('refuses a NaN grant amount because every later comparison would be false', () => {
    const l = ledger(100);
    expect(() => l.root.issue({ amount: Number.NaN, key: 'h1' })).toThrow(/never fires/);
  });

  it('refuses a missing idempotency key', () => {
    const l = ledger(100);
    expect(() => l.root.issue({ amount: 10, key: '' })).toThrow(InvalidArgumentError);
  });

  it('refuses a non string label', () => {
    const l = ledger(100);
    expect(() => l.root.issue({ amount: 10, key: 'h1', label: 7 as never })).toThrow(
      InvalidArgumentError,
    );
  });

  it('refuses to issue from a grant it has never seen', () => {
    const l = ledger(100);
    expect(() => l.issue({ from: 'nope', amount: 1, key: 'h1' })).toThrow(UnknownGrantError);
  });

  it('refuses an empty grant id', () => {
    const l = ledger(100);
    expect(() => l.report('')).toThrow(/non empty string/);
  });
});

describe('spend is bounded by the grant, not by the tree', () => {
  it('reduces available and reports what is left', () => {
    const l = ledger(1_000);
    const receipt = l.root.spend({ amount: 250, key: 's1' });
    expect(receipt.amount).toBe(250);
    expect(receipt.availableAfter).toBe(750);
    expect(receipt.replayed).toBe(false);
    expect(l.totalSpent()).toBe(250);
  });

  it('refuses a spend beyond the grant even when the root has plenty of headroom', () => {
    const l = ledger(1_000);
    const baton = l.root.issue({ amount: 100, key: 'h1' });
    const child = l.adopt(baton.envelope);
    expect(l.available()).toBe(900);
    expect(() => child.spend({ amount: 101, key: 's1' })).toThrow(/hard sublimit/);
  });

  it('will not let a grant spend what it has already escrowed to its own children', () => {
    const l = ledger(1_000);
    const a = l.adopt(l.root.issue({ amount: 500, key: 'h1' }).envelope);
    a.issue({ amount: 400, key: 'h2' });
    expect(a.available()).toBe(100);
    expect(() => a.spend({ amount: 150, key: 's1' })).toThrow(InsufficientBudgetError);
  });

  it('lets the root spend directly', () => {
    const l = ledger(50);
    l.root.spend({ amount: 50, key: 's1' });
    expect(l.available()).toBe(0);
  });

  it('stops two siblings from jointly exceeding their parent', () => {
    const l = ledger(1_000);
    const parent = l.adopt(l.root.issue({ amount: 300, key: 'h1' }).envelope);
    parent.issue({ amount: 200, key: 'h2' });
    expect(() => parent.issue({ amount: 200, key: 'h3' })).toThrow(InsufficientBudgetError);
  });

  it('counts a spend at the bottom of a chain against the cap', () => {
    const l = ledger(1_000);
    const a = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    const b = l.adopt(a.issue({ amount: 600, key: 'h2' }).envelope);
    const c = l.adopt(b.issue({ amount: 400, key: 'h3' }).envelope);
    c.spend({ amount: 400, key: 's1' });
    expect(l.totalSpent()).toBe(400);
    const report = l.audit();
    expect(report.totalSpent + report.rootAvailable + report.heldByOpenGrants).toBe(1_000);
  });

  it('refuses a spend with a missing key', () => {
    const l = ledger(100);
    expect(() => l.root.spend({ amount: 1, key: undefined as never })).toThrow(
      InvalidArgumentError,
    );
  });

  it('refuses a spend against an unknown grant', () => {
    const l = ledger(100);
    expect(() => l.spend({ holder: 'ghost', amount: 1, key: 's1' })).toThrow(UnknownGrantError);
  });

  it('never lets total spend exceed the cap across a long mixed sequence', () => {
    const l = ledger(10_000);
    const holders = [l.root];
    for (let i = 0; i < 40; i += 1) {
      const holder = holders[i % holders.length]!;
      const room = holder.available();
      if (room >= 100) {
        holders.push(l.adopt(holder.issue({ amount: 100, key: `h${i}` }).envelope));
      }
      const spendable = Math.min(37, holder.available());
      if (spendable > 0) holder.spend({ amount: spendable, key: `s${i}` });
    }
    expect(l.totalSpent()).toBeLessThanOrEqual(10_000);
    const report = l.audit();
    expect(report.totalSpent + report.rootAvailable + report.heldByOpenGrants).toBe(10_000);
  });
});

describe('idempotency keys', () => {
  it('replaying an issue key returns the same grant and escrows only once', () => {
    const l = ledger(1_000);
    const first = l.root.issue({ amount: 400, key: 'h1' });
    const second = l.root.issue({ amount: 400, key: 'h1' });
    expect(second.grant).toBe(first.grant);
    expect(second.replayed).toBe(true);
    expect(l.available()).toBe(600);
  });

  it('hands back an identical envelope on a replayed issue', () => {
    const l = ledger(1_000);
    const first = l.root.issue({ amount: 400, key: 'h1' });
    const second = l.root.issue({ amount: 400, key: 'h1' });
    expect(second.envelope).toEqual(first.envelope);
  });

  it('does not treat an omitted label on a retry as a conflict', () => {
    const l = ledger(1_000);
    const first = l.root.issue({ amount: 100, key: 'h1' });
    l.root.issue({ amount: 200, key: 'h2', label: 'other' });
    const retry = l.root.issue({ amount: 100, key: 'h1' });
    expect(retry.grant).toBe(first.grant);
  });

  it('refuses an issue key reused with a different amount', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 400, key: 'h1' });
    expect(() => l.root.issue({ amount: 500, key: 'h1' })).toThrow(IdempotencyConflictError);
  });

  it('refuses an issue key reused from a different issuer', () => {
    const l = ledger(1_000);
    const a = l.adopt(l.root.issue({ amount: 500, key: 'h1' }).envelope);
    expect(() => a.issue({ amount: 500, key: 'h1' })).toThrow(IdempotencyConflictError);
  });

  it('refuses an issue key reused with a different explicit label', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 400, key: 'h1', label: 'search' });
    expect(() => l.root.issue({ amount: 400, key: 'h1', label: 'summarise' })).toThrow(
      IdempotencyConflictError,
    );
  });

  it('replaying a spend key returns the original receipt and charges once', () => {
    const l = ledger(1_000);
    const first = l.root.spend({ amount: 300, key: 's1' });
    const second = l.root.spend({ amount: 300, key: 's1' });
    expect(second.amount).toBe(first.amount);
    expect(second.availableAfter).toBe(first.availableAfter);
    expect(second.replayed).toBe(true);
    expect(l.totalSpent()).toBe(300);
  });

  it('refuses a spend key reused with a different amount', () => {
    const l = ledger(1_000);
    l.root.spend({ amount: 300, key: 's1' });
    expect(() => l.root.spend({ amount: 1, key: 's1' })).toThrow(IdempotencyConflictError);
  });

  it('refuses a spend key reused against a different grant', () => {
    const l = ledger(1_000);
    const child = l.adopt(l.root.issue({ amount: 500, key: 'h1' }).envelope);
    l.root.spend({ amount: 100, key: 's1' });
    expect(() => child.spend({ amount: 100, key: 's1' })).toThrow(IdempotencyConflictError);
  });

  it('refuses a key that was used for an issue and is now offered for a spend', () => {
    const l = ledger(1_000);
    l.root.issue({ amount: 400, key: 'shared' });
    expect(() => l.root.spend({ amount: 10, key: 'shared' })).toThrow(/already used for issuing/);
  });

  it('keeps keys scoped to their own ledger', () => {
    const one = ledger(100);
    const two = ledger(100);
    one.root.spend({ amount: 10, key: 'k' });
    expect(() => two.root.spend({ amount: 25, key: 'k' })).not.toThrow();
  });
});

describe('reporting', () => {
  it('reports the shape of a grant', () => {
    const l = ledger(1_000);
    const baton = l.root.issue({ amount: 400, key: 'h1', label: 'worker' });
    const child = l.adopt(baton.envelope);
    child.spend({ amount: 150, key: 's1' });

    const report = child.report();
    expect(report.label).toBe('worker');
    expect(report.issuer).toBe(ROOT);
    expect(report.granted).toBe(400);
    expect(report.directSpent).toBe(150);
    expect(report.available).toBe(250);
    expect(report.state).toBe('open');
  });

  it('reports the root as having no issuer', () => {
    expect(ledger(10).report(ROOT).issuer).toBeNull();
  });

  it('rebuilds a handle from a grant id', () => {
    const l = ledger(1_000);
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(l.handle(baton.grant).available()).toBe(400);
  });

  it('refuses to build a handle for an unknown grant', () => {
    expect(() => ledger(10).handle('missing')).toThrow(UnknownGrantError);
  });

  it('refuses to spend on a grant that has settled', () => {
    const l = ledger(1_000);
    const child = l.adopt(l.root.issue({ amount: 400, key: 'h1' }).envelope);
    child.settle();
    expect(() => child.spend({ amount: 1, key: 's1' })).toThrow(GrantClosedError);
  });
});
