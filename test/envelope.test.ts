import { describe, expect, it } from 'vitest';
import {
  BudgetLedger,
  GrantClosedError,
  InvalidEnvelopeError,
  LedgerCorruptError,
  ROOT,
  UnknownGrantError,
  decodeEnvelope,
  encodeEnvelope,
  openBudget,
  sealEnvelope,
} from '../src/index.js';

interface RawNode {
  size: number;
  directSpent: number;
  childCommitment: number;
  contribution: number;
  children: string[];
  issuer: string | null;
}

/**
 * The internals are `private` in TypeScript only, which is what makes it
 * possible to prove that a corrupted cached figure is actually detected rather
 * than merely assumed to be impossible.
 */
function internals(ledger: BudgetLedger): Map<string, RawNode> {
  return (ledger as unknown as { nodes: Map<string, RawNode> }).nodes;
}

describe('envelopes', () => {
  it('round trips through the wire format', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(decodeEnvelope(encodeEnvelope(baton.envelope))).toEqual(baton.envelope);
  });

  it('encodes the same envelope to the same string every time', () => {
    const l = openBudget({ cap: 1_000, id: 'fixed' });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(encodeEnvelope(baton.envelope)).toBe(encodeEnvelope(baton.envelope));
  });

  it('detects an amount edited after sealing', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    const tampered = { ...baton.envelope, amount: 900 };
    expect(() => l.adopt(tampered)).toThrow(/does not match its own checksum/);
  });

  it('detects a grant id edited after sealing', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(() => l.adopt({ ...baton.envelope, grant: 'other' })).toThrow(InvalidEnvelopeError);
  });

  it('detects an issuer edited after sealing', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(() => l.adopt({ ...baton.envelope, issuer: 'someone-else' })).toThrow(
      InvalidEnvelopeError,
    );
  });

  it('refuses an empty encoded envelope', () => {
    expect(() => decodeEnvelope('')).toThrow(/non empty string/);
  });

  it('refuses a string that is not base64url JSON', () => {
    expect(() => decodeEnvelope('%%%not-base64%%%')).toThrow(InvalidEnvelopeError);
  });

  it('refuses an encoded array', () => {
    expect(() => decodeEnvelope(Buffer.from('[1,2,3]').toString('base64url'))).toThrow(
      /not a JSON object/,
    );
  });

  it('refuses an unknown wire version rather than guessing at fields', () => {
    const wire = Buffer.from(JSON.stringify({ v: 99, l: 'x', g: 'y', i: 'z', a: 1, c: 'c' }));
    expect(() => decodeEnvelope(wire.toString('base64url'))).toThrow(/wire version/);
  });

  it('refuses an encoded envelope with a missing field', () => {
    const wire = Buffer.from(JSON.stringify({ v: 1, l: 'x', g: 'y', a: 1, c: 'c' }));
    expect(() => decodeEnvelope(wire.toString('base64url'))).toThrow(/missing fields/);
  });

  it('refuses an encoded envelope whose amount arrived as a string', () => {
    const wire = Buffer.from(JSON.stringify({ v: 1, l: 'x', g: 'y', i: 'z', a: '1', c: 'c' }));
    expect(() => decodeEnvelope(wire.toString('base64url'))).toThrow(/wrong type/);
  });

  it('refuses an Envelope object that is missing fields', () => {
    const l = openBudget({ cap: 100 });
    expect(() => l.adopt({ ledger: l.id, grant: 'g' } as never)).toThrow(/An Envelope object/);
  });

  it('refuses a null envelope', () => {
    const l = openBudget({ cap: 100 });
    expect(() => l.adopt(null as never)).toThrow(InvalidEnvelopeError);
  });

  it('refuses an envelope sealed by a different ledger', () => {
    const one = openBudget({ cap: 1_000, id: 'one' });
    const two = openBudget({ cap: 1_000, id: 'two' });
    const baton = one.root.issue({ amount: 400, key: 'h1' });
    expect(() => two.adopt(baton.envelope)).toThrow(/sealed by ledger one/);
  });

  it('refuses a well formed envelope naming a grant nobody escrowed', () => {
    const l = openBudget({ cap: 1_000, id: 'fixed' });
    const forged = sealEnvelope({ ledger: 'fixed', grant: 'invented', issuer: ROOT, amount: 500 });
    expect(() => l.adopt(forged)).toThrow(UnknownGrantError);
  });

  it('refuses an envelope whose amount disagrees with the escrow, checksum and all', () => {
    const l = openBudget({ cap: 1_000, id: 'fixed' });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    const resealed = sealEnvelope({
      ledger: 'fixed',
      grant: baton.grant,
      issuer: ROOT,
      amount: 900,
    });
    expect(() => l.adopt(resealed)).toThrow(/the ledger escrowed 400/);
  });

  it('hands back the same grant when the same envelope is delivered twice', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    const first = l.adopt(baton.envelope);
    const second = l.adopt(encodeEnvelope(baton.envelope));
    expect(second.id).toBe(first.id);
    expect(l.available()).toBe(600);
    expect(second.available()).toBe(400);
  });

  it('refuses to adopt a grant that has already settled', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    l.adopt(baton.envelope).settle();
    expect(() => l.adopt(baton.envelope)).toThrow(GrantClosedError);
  });

  it('accepts both the object form and the encoded form', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    expect(l.adopt(baton.envelope).id).toBe(l.adopt(encodeEnvelope(baton.envelope)).id);
  });
});

describe('audit', () => {
  it('reports the conservation identity for a healthy ledger', () => {
    const l = openBudget({ cap: 1_000 });
    const a = l.adopt(l.root.issue({ amount: 700, key: 'h1' }).envelope);
    a.spend({ amount: 200, key: 's1' });

    const report = l.audit();
    expect(report.cap).toBe(1_000);
    expect(report.totalSpent).toBe(200);
    expect(report.rootAvailable).toBe(300);
    expect(report.heldByOpenGrants).toBe(500);
    expect(report.openGrants).toBe(2);
    expect(report.settledGrants).toBe(0);
    expect(report.grants).toHaveLength(2);
  });

  it('counts settled grants separately once they have returned', () => {
    const l = openBudget({ cap: 1_000 });
    l.adopt(l.root.issue({ amount: 700, key: 'h1' }).envelope).settle();
    const report = l.audit();
    expect(report.settledGrants).toBe(1);
    expect(report.rootAvailable).toBe(1_000);
    expect(report.heldByOpenGrants).toBe(0);
  });

  it('catches a fabricated spend that was never charged to a grant', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    const node = internals(l).get(baton.grant)!;
    node.directSpent = 4_000;
    expect(() => l.audit()).toThrow(LedgerCorruptError);
  });

  it('catches a child commitment that no longer matches its children', () => {
    const l = openBudget({ cap: 1_000 });
    l.root.issue({ amount: 400, key: 'h1' });
    const root = internals(l).get(ROOT)!;
    root.childCommitment = 100;
    expect(() => l.audit()).toThrow(/cached child commitment/);
  });

  it('catches a refund that was credited twice by hand', () => {
    const l = openBudget({ cap: 1_000 });
    const child = l.adopt(l.root.issue({ amount: 800, key: 'h1' }).envelope);
    child.spend({ amount: 300, key: 's1' });
    child.settle();

    // Exactly the mutation the naive return path performs on a retry.
    const root = internals(l).get(ROOT)!;
    root.childCommitment -= 500;
    expect(() => l.audit()).toThrow(/Conservation failed/);
  });

  it('names every problem it found', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    internals(l).get(baton.grant)!.contribution = 7;
    try {
      l.audit();
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerCorruptError);
      expect((error as LedgerCorruptError).problems.length).toBeGreaterThan(0);
    }
  });

  it('catches a child pointing at an issuer that does not claim it', () => {
    const l = openBudget({ cap: 1_000 });
    const baton = l.root.issue({ amount: 400, key: 'h1' });
    internals(l).get(baton.grant)!.issuer = 'somewhere-else';
    expect(() => l.audit()).toThrow(/names somewhere-else as its issuer/);
  });

  it('catches a dangling child reference', () => {
    const l = openBudget({ cap: 1_000 });
    l.root.issue({ amount: 400, key: 'h1' });
    internals(l).get(ROOT)!.children.push('ghost');
    expect(() => l.audit()).toThrow(/not in the ledger/);
  });

  it('refuses every later operation once the ledger is corrupt', () => {
    const l = openBudget({ cap: 1_000 });
    internals(l).get(ROOT)!.directSpent = 5_000;
    expect(() => l.available()).toThrow(LedgerCorruptError);
    expect(() => l.totalSpent()).toThrow(LedgerCorruptError);
    expect(() => l.root.spend({ amount: 1, key: 's1' })).toThrow(LedgerCorruptError);
    expect(() => l.root.issue({ amount: 1, key: 'h1' })).toThrow(LedgerCorruptError);
  });

  it('carries a stable error code on every failure it raises', () => {
    const l = openBudget({ cap: 10 });
    internals(l).get(ROOT)!.childCommitment = 4;
    try {
      l.audit();
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as LedgerCorruptError).code).toBe('LEDGER_CORRUPT');
    }
  });
});
