import { describe, expect, it } from 'vitest';
import { InsufficientBudgetError, InvalidArgumentError, costOf, meteredCall, openBudget, usageFrom } from '../src/index.js';

describe('usageFrom', () => {
  it('reads an Anthropic Messages usage block with cache tokens', () => {
    const u = usageFrom({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 });
    expect(u).toEqual({ source: 'anthropic', inputTokens: 100, outputTokens: 50, cacheReadTokens: 2000, cacheCreationTokens: 300 });
  });

  it('accepts a whole response and tolerates null cache fields', () => {
    const u = usageFrom({ id: 'msg_1', usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: null } });
    expect(u).toMatchObject({ source: 'anthropic', inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 0 });
  });

  it('reads OpenAI Chat usage and removes cached tokens from input', () => {
    const u = usageFrom({ prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 600 } });
    expect(u).toEqual({ source: 'openai-chat', inputTokens: 400, outputTokens: 200, cacheReadTokens: 600, cacheCreationTokens: 0 });
  });

  it('reads OpenAI Responses usage', () => {
    const u = usageFrom({ input_tokens: 1000, output_tokens: 200, total_tokens: 1200, input_tokens_details: { cached_tokens: 250 } });
    expect(u).toEqual({ source: 'openai-responses', inputTokens: 750, outputTokens: 200, cacheReadTokens: 250, cacheCreationTokens: 0 });
  });

  it('reads Vercel AI SDK usage in both field spellings', () => {
    expect(usageFrom({ inputTokens: 90, outputTokens: 10, cachedInputTokens: 40 })).toMatchObject({ source: 'ai-sdk', inputTokens: 50, cacheReadTokens: 40, outputTokens: 10 });
    expect(usageFrom({ promptTokens: 9, completionTokens: 1 })).toMatchObject({ source: 'ai-sdk', inputTokens: 9, outputTokens: 1 });
  });

  it('refuses unknown shapes and damaged counts', () => {
    expect(() => usageFrom({ tokens: 5 })).toThrow(InvalidArgumentError);
    expect(() => usageFrom(null)).toThrow(InvalidArgumentError);
    expect(() => usageFrom({ input_tokens: 5, output_tokens: -1 })).toThrow(InvalidArgumentError);
  });
});

describe('costOf', () => {
  const usage = usageFrom({ input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 });

  it('applies caller rates per class and rounds up to a whole unit', () => {
    // 100*2 + 50*10 + 2000*1 + 300*4 = 3900 per 1000 tokens = 3.9
    expect(costOf(usage, { input: 2, output: 10, cacheRead: 1, cacheCreation: 4, per: 1000 })).toBe(4);
  });

  it('charges cache tokens at the input rate when no cache rate is given', () => {
    expect(costOf(usage, { input: 1, output: 1, per: 1 })).toBe(2450);
  });

  it('does not round an exact amount up', () => {
    expect(costOf(usageFrom({ input_tokens: 1_000_000, output_tokens: 0 }), { input: 3, output: 15 })).toBe(3);
  });

  it('refuses missing or invalid rates', () => {
    expect(() => costOf(usage, { input: NaN, output: 1 })).toThrow(InvalidArgumentError);
    expect(() => costOf(usage, { input: 1, output: 1, per: 0 })).toThrow(InvalidArgumentError);
  });
});

describe('meteredCall', () => {
  const rates = { input: 1, output: 1, per: 1 };

  it('escrows during the call, charges real usage, and returns the rest', async () => {
    const ledger = openBudget({ cap: 1000 });
    let duringCall = -1;
    const out = await meteredCall(ledger, {
      reserve: 400,
      key: 'call-1',
      run: async () => {
        duringCall = ledger.available();
        return { usage: { input_tokens: 100, output_tokens: 50 } };
      },
      cost: (r) => costOf(usageFrom(r), rates),
    });
    expect(duringCall).toBe(600);
    expect(out).toMatchObject({ cost: 150, charged: 150, overrun: 0 });
    expect(out.settlement.returned).toBe(250);
    expect(ledger.available()).toBe(850);
    expect(ledger.totalSpent()).toBe(150);
  });

  it('refuses before running when the reserve is not available', async () => {
    const ledger = openBudget({ cap: 100 });
    let ran = false;
    await expect(meteredCall(ledger, { reserve: 101, key: 'k', run: async () => { ran = true; return 1; }, cost: () => 1 })).rejects.toThrow(InsufficientBudgetError);
    expect(ran).toBe(false);
  });

  it('returns the escrow in full when the call throws', async () => {
    const ledger = openBudget({ cap: 100 });
    await expect(meteredCall(ledger, { reserve: 60, key: 'k', run: async () => { throw new Error('503'); }, cost: () => 1 })).rejects.toThrow('503');
    expect(ledger.available()).toBe(100);
    ledger.audit();
  });

  it('caps the charge at the reserve and reports the overrun', async () => {
    const ledger = openBudget({ cap: 100 });
    const out = await meteredCall(ledger, { reserve: 30, key: 'k', run: async () => 'x', cost: () => 45 });
    expect(out).toMatchObject({ cost: 45, charged: 30, overrun: 15 });
    expect(ledger.available()).toBe(70);
  });

  it('draws from a delegated grant and respects its sublimit', async () => {
    const ledger = openBudget({ cap: 1000 });
    const baton = ledger.root.issue({ amount: 100, key: 'task' });
    await expect(meteredCall(ledger, { from: baton.grant, reserve: 150, key: 'k', run: async () => 1, cost: () => 1 })).rejects.toThrow(InsufficientBudgetError);
    await meteredCall(ledger, { from: baton.grant, reserve: 80, key: 'k2', run: async () => 1, cost: () => 20 });
    expect(ledger.available(baton.grant)).toBe(80);
  });

  it('rejects a fractional cost and releases the escrow', async () => {
    const ledger = openBudget({ cap: 100 });
    await expect(meteredCall(ledger, { reserve: 10, key: 'k', run: async () => 1, cost: () => 1.5 })).rejects.toThrow(InvalidArgumentError);
    expect(ledger.available()).toBe(100);
  });
});
