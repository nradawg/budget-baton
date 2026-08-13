import { describe, expect, it } from 'vitest';
import {
  GrantClosedError,
  InsufficientBudgetError,
  OpenChildrenError,
  ROOT,
  UnknownGrantError,
  openBudget,
} from '../src/index.js';

/**
 * The return path is where budget handoff usually breaks, so these tests are
 * written against retries rather than against the happy path.
 */

describe('the return path', () => {
  it('returns the unused portion to the issuer exactly once', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });

    const settlement = child.settle();
    expect(settlement.granted).toBe(800);
    expect(settlement.consumed).toBe(300);
    expect(settlement.returned).toBe(500);
    expect(l.available()).toBe(700);
  });

  it('is unchanged by a second settle of the same grant', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });

    const first = child.settle();
    const second = child.settle();

    expect(second.returned).toBe(first.returned);
    expect(second.consumed).toBe(first.consumed);
    expect(second.replayed).toBe(true);
    expect(l.available()).toBe(700);
  });

  it('is unchanged by five settles of the same grant', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });

    for (let i = 0; i < 5; i += 1) child.settle();
    expect(l.available()).toBe(700);
    expect(l.totalSpent()).toBe(300);
  });

  it('does not open headroom that a later spend can use up', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });
    child.settle();
    child.settle();
    child.settle();

    expect(() => l.root.spend({ amount: 701, key: 's2' })).toThrow(InsufficientBudgetError);
    l.root.spend({ amount: 700, key: 's3' });
    expect(l.totalSpent()).toBe(1_000);
    expect(l.available()).toBe(0);
  });

  it('survives a retried return interleaved with fresh handoffs', () => {
    const l = openBudget({ cap: 1_000 });
    const a = l.adopt(l.root.issue({ amount: 600, key: 'h1' }).envelope);
    a.spend({ amount: 100, key: 's1' });
    a.settle();

    const b = l.adopt(l.root.issue({ amount: 500, key: 'h2' }).envelope);
    a.settle();
    b.spend({ amount: 500, key: 's2' });
    a.settle();

    expect(l.totalSpent()).toBe(600);
    expect(l.available()).toBe(400);
    const report = l.audit();
    expect(report.totalSpent + report.rootAvailable + report.heldByOpenGrants).toBe(1_000);
  });

  it('lets the issuer reissue exactly the returned amount and not one unit more', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 250, key: 's1' });
    child.settle();
    child.settle();

    expect(l.available()).toBe(750);
    expect(() => l.root.issue({ amount: 751, key: 'h2' })).toThrow(InsufficientBudgetError);
    expect(l.root.issue({ amount: 750, key: 'h3' }).amount).toBe(750);
  });

  it('rolls descendant spend into the consumed total', () => {
    const l = openBudget({ cap: 1_000 });
    const a = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    const b = l.adopt(a.issue({ amount: 600, key: 'h2' }).envelope);
    a.spend({ amount: 50, key: 's1' });
    b.spend({ amount: 120, key: 's2' });

    b.settle();
    const settlement = a.settle();
    expect(settlement.consumed).toBe(170);
    expect(settlement.returned).toBe(630);
    expect(l.available()).toBe(830);
  });

  it('takes no amount from the caller, so a lying child cannot inflate its refund', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 800, key: 's1' });

    // settle() has no parameters by design. The only number it can report is the
    // one the ledger recorded when the spends went through.
    const settlement = child.settle();
    expect(settlement.consumed).toBe(800);
    expect(settlement.returned).toBe(0);
    expect(l.available()).toBe(200);
  });

  it('refuses to settle while a grant it issued is still open, and names it', () => {
    const l = openBudget({ cap: 1_000 });
    const a = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    const b = a.issue({ amount: 600, key: 'h2' });

    try {
      a.settle();
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(OpenChildrenError);
      expect((error as OpenChildrenError).open).toEqual([b.grant]);
      expect((error as OpenChildrenError).message).toContain(b.grant);
    }
  });

  it('settles once the children are settled', () => {
    const l = openBudget({ cap: 1_000 });
    const a = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    const b = l.adopt(a.issue({ amount: 600, key: 'h2' }).envelope);
    b.settle();
    expect(a.settle().returned).toBe(800);
    expect(l.available()).toBe(1_000);
  });

  it('refuses to settle the root because there is nowhere to return to', () => {
    const l = openBudget({ cap: 1_000 });
    expect(() => l.settle(ROOT)).toThrow(GrantClosedError);
  });

  it('refuses to settle a grant it has never seen', () => {
    const l = openBudget({ cap: 1_000 });
    expect(() => l.settle('phantom')).toThrow(UnknownGrantError);
  });

  it('refuses to issue from a settled grant and says where the budget went', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.settle();
    expect(() => child.issue({ amount: 10, key: 'h2' })).toThrow(/handed back/);
  });

  it('keeps the audit identity across a settle heavy sequence', () => {
    const l = openBudget({ cap: 5_000 });
    const handles = [l.root];
    for (let i = 0; i < 12; i += 1) {
      const holder = handles[i % handles.length]!;
      if (holder.available() >= 200) {
        handles.push(l.adopt(holder.issue({ amount: 200, key: `h${i}` }).envelope));
      }
      if (holder.available() >= 25) holder.spend({ amount: 25, key: `s${i}` });
    }
    for (let round = 0; round < 3; round += 1) {
      for (const handle of [...handles].reverse()) {
        if (handle.id === ROOT) continue;
        try {
          handle.settle();
        } catch {
          // Settling out of order is refused while children are open. Retrying
          // the whole list is exactly the sloppy caller this must survive.
        }
      }
    }
    const report = l.audit();
    expect(report.totalSpent + report.rootAvailable + report.heldByOpenGrants).toBe(5_000);
    expect(report.totalSpent).toBeLessThanOrEqual(5_000);
  });
});

/**
 * The two implementations this library exists to replace, written out so the
 * failure is visible rather than asserted.
 */
describe('the implementations this replaces', () => {
  it('shows a shared remainder letting the tree spend twice the cap', () => {
    // The naive handoff: put the remaining budget in the envelope and carry on
    // spending against your own copy of it.
    class SharedRemainder {
      spent = 0;
      constructor(public remaining: number) {}
      handoff(): SharedRemainder {
        return new SharedRemainder(this.remaining);
      }
      spend(amount: number): boolean {
        if (amount > this.remaining) return false;
        this.remaining -= amount;
        this.spent += amount;
        return true;
      }
    }

    const parent = new SharedRemainder(1_000);
    const child = parent.handoff();
    expect(child.spend(1_000)).toBe(true);
    expect(parent.spend(1_000)).toBe(true);
    expect(parent.spent + child.spent).toBe(2_000);

    const l = openBudget({ cap: 1_000 });
    const held = l.adopt(l.root.issue({ amount: 1_000, key: 'h1' }).envelope);
    held.spend({ amount: 1_000, key: 's1' });
    expect(() => l.root.spend({ amount: 1_000, key: 's2' })).toThrow(InsufficientBudgetError);
    expect(l.totalSpent()).toBe(1_000);
  });

  it('shows a credited refund double counting when the return is retried', () => {
    // The disciplined version: reserve at handoff, then credit the refund the
    // child reports on the way back. Correct until the return is delivered
    // twice, which is what every at-least-once transport eventually does.
    class CreditBack {
      spent = 0;
      constructor(public available: number) {}
      handoff(amount: number): number {
        this.available -= amount;
        return amount;
      }
      creditRefund(unused: number): void {
        this.available += unused;
      }
      spend(amount: number): boolean {
        if (amount > this.available) return false;
        this.available -= amount;
        this.spent += amount;
        return true;
      }
    }

    const parent = new CreditBack(1_000);
    parent.handoff(800);
    const childSpent = 300;
    parent.creditRefund(800 - childSpent);
    parent.creditRefund(800 - childSpent); // the retry
    expect(parent.available).toBe(1_200);
    expect(parent.spend(1_200)).toBe(true);
    expect(parent.spent + childSpent).toBe(1_500);

    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });
    child.settle();
    child.settle();
    expect(l.available()).toBe(700);
    expect(() => l.root.spend({ amount: 1_200, key: 's2' })).toThrow(InsufficientBudgetError);
  });

  it('shows a duplicated handoff escrowing twice without an operation log', () => {
    class NoKeys {
      constructor(public available: number) {}
      handoff(amount: number): number {
        this.available -= amount;
        return amount;
      }
    }

    const parent = new NoKeys(1_000);
    parent.handoff(600);
    parent.handoff(600); // the same handoff, delivered twice
    expect(parent.available).toBe(-200);

    const l = openBudget({ cap: 1_000 });
    l.root.issue({ amount: 600, key: 'h1' });
    l.root.issue({ amount: 600, key: 'h1' });
    expect(l.available()).toBe(400);
  });
});
