/**
 * Adapters from real provider `usage` blocks to a ledger amount, and a wrapper
 * that escrows before a model call and charges what the call actually used.
 *
 * No prices live here. Rates are caller input, in the same whole unit the
 * ledger meters, per `per` tokens.
 */
import { BudgetLedger, ROOT } from './ledger.js';
import { InvalidArgumentError, type GrantId, type IdempotencyKey, type Settlement } from './types.js';

export type UsageSource = 'anthropic' | 'openai-chat' | 'openai-responses' | 'ai-sdk';

/** Token counts with cache traffic split out, so each class can carry its own rate. */
export interface TokenUsage {
  readonly source: UsageSource;
  /** Input tokens that were neither read from nor written to a cache. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/** Caller supplied rates, in ledger units per `per` tokens (default one million). */
export interface TokenRates {
  readonly input: number;
  readonly output: number;
  /** Defaults to `input`, which never undercharges. */
  readonly cacheRead?: number;
  /** Defaults to `input`. */
  readonly cacheCreation?: number;
  readonly per?: number;
}

function count(value: unknown, field: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidArgumentError(
      `The usage field ${field} must be a non negative number and received ${JSON.stringify(value)}. A damaged token count would be charged as if it were real. Pass the usage block exactly as the provider returned it.`);
  }
  return value;
}

function has(source: Record<string, unknown>, key: string): boolean {
  return typeof source[key] === 'number';
}

function details(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Normalizes a provider usage block. Accepts the block itself or a response
 * object that has it under `usage`.
 *
 * Anthropic reports cache tokens beside `input_tokens`; OpenAI and the AI SDK
 * report cached tokens as a subset of the input count, so those are subtracted
 * to keep the four classes disjoint.
 */
export function usageFrom(raw: unknown): TokenUsage {
  if (typeof raw !== 'object' || raw === null) {
    throw new InvalidArgumentError(
      `usageFrom needs a provider usage object and received ${JSON.stringify(raw)}. Without token counts there is nothing to charge, and charging zero would let the call run free. Pass response.usage.`);
  }
  let u = raw as Record<string, unknown>;
  if (typeof u['usage'] === 'object' && u['usage'] !== null) u = u['usage'] as Record<string, unknown>;

  if (has(u, 'prompt_tokens') || has(u, 'completion_tokens')) {
    const cached = count(details(u, 'prompt_tokens_details')['cached_tokens'], 'prompt_tokens_details.cached_tokens');
    return split('openai-chat', count(u['prompt_tokens'], 'prompt_tokens'), count(u['completion_tokens'], 'completion_tokens'), cached);
  }
  if (has(u, 'input_tokens') || has(u, 'output_tokens')) {
    if (typeof u['input_tokens_details'] === 'object' || typeof u['output_tokens_details'] === 'object' || has(u, 'total_tokens')) {
      const cached = count(details(u, 'input_tokens_details')['cached_tokens'], 'input_tokens_details.cached_tokens');
      return split('openai-responses', count(u['input_tokens'], 'input_tokens'), count(u['output_tokens'], 'output_tokens'), cached);
    }
    return {
      source: 'anthropic',
      inputTokens: count(u['input_tokens'], 'input_tokens'),
      outputTokens: count(u['output_tokens'], 'output_tokens'),
      cacheReadTokens: count(u['cache_read_input_tokens'], 'cache_read_input_tokens'),
      cacheCreationTokens: count(u['cache_creation_input_tokens'], 'cache_creation_input_tokens'),
    };
  }
  if (has(u, 'inputTokens') || has(u, 'outputTokens')) {
    return split('ai-sdk', count(u['inputTokens'], 'inputTokens'), count(u['outputTokens'], 'outputTokens'), count(u['cachedInputTokens'], 'cachedInputTokens'));
  }
  if (has(u, 'promptTokens') || has(u, 'completionTokens')) {
    return split('ai-sdk', count(u['promptTokens'], 'promptTokens'), count(u['completionTokens'], 'completionTokens'), 0);
  }
  throw new InvalidArgumentError(
    `usageFrom did not recognise a usage block with keys ${JSON.stringify(Object.keys(u))}. Guessing would charge the wrong amount. Supported shapes are Anthropic Messages, OpenAI Chat Completions, OpenAI Responses, and Vercel AI SDK usage.`);
}

function split(source: UsageSource, input: number, output: number, cached: number): TokenUsage {
  return {
    source,
    inputTokens: Math.max(0, input - cached),
    outputTokens: output,
    cacheReadTokens: Math.min(cached, input),
    cacheCreationTokens: 0,
  };
}

function rate(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidArgumentError(
      `The rate ${field} must be a non negative number and received ${JSON.stringify(value)}. This library ships no prices, so every rate has to come from the caller. Pass ledger units per \`per\` tokens.`);
  }
  return value;
}

/** Whole ledger units for a usage block, rounded up so a fraction is never spent for free. */
export function costOf(usage: TokenUsage, rates: TokenRates): number {
  const per = rates.per ?? 1_000_000;
  if (typeof per !== 'number' || !Number.isFinite(per) || per <= 0) {
    throw new InvalidArgumentError(`rates.per must be a positive number and received ${JSON.stringify(per)}. It is the token count the rates are quoted against. Use 1_000_000 for per million pricing.`);
  }
  const input = rate(rates.input, 'input');
  const output = rate(rates.output, 'output');
  const cacheRead = rates.cacheRead === undefined ? input : rate(rates.cacheRead, 'cacheRead');
  const cacheCreation = rates.cacheCreation === undefined ? input : rate(rates.cacheCreation, 'cacheCreation');
  const raw =
    usage.inputTokens * input +
    usage.outputTokens * output +
    usage.cacheReadTokens * cacheRead +
    usage.cacheCreationTokens * cacheCreation;
  return Math.ceil(raw / per - 1e-9);
}

export interface MeteredCallRequest<T> {
  /** Grant to draw from. Defaults to the root. */
  from?: GrantId;
  /** Most this call may cost. Escrowed before `run` starts; the call is refused if it is not available. */
  reserve: number;
  key: IdempotencyKey;
  run: () => Promise<T>;
  /** Actual cost in ledger units, for example `r => costOf(usageFrom(r), rates)`. */
  cost: (result: T) => number;
}

export interface MeteredCallResult<T> {
  readonly result: T;
  readonly grant: GrantId;
  /** What `cost` reported. */
  readonly cost: number;
  /** What the ledger recorded: `cost`, capped at `reserve`. */
  readonly charged: number;
  /** cost minus charged. Above zero means the reserve was too small for what the provider billed. */
  readonly overrun: number;
  readonly settlement: Settlement;
}

/**
 * Escrows `reserve`, runs the call, charges the real cost, and returns the
 * rest. If the reserve is not available this throws before `run` is invoked.
 * If `run` throws, the escrow is returned in full and the error is rethrown.
 */
export async function meteredCall<T>(ledger: BudgetLedger, request: MeteredCallRequest<T>): Promise<MeteredCallResult<T>> {
  const baton = ledger.issue({
    from: request.from ?? ROOT,
    amount: request.reserve,
    key: `${request.key}:reserve`,
    label: `call ${request.key}`,
  });
  let result: T;
  let cost: number;
  try {
    result = await request.run();
    cost = request.cost(result);
    if (typeof cost !== 'number' || !Number.isInteger(cost) || cost < 0) {
      throw new InvalidArgumentError(
        `The cost function for call ${request.key} must return a whole non negative number and returned ${JSON.stringify(cost)}. The ledger only records whole units. Use costOf, which rounds up.`);
    }
  } catch (error) {
    ledger.settle(baton.grant);
    throw error;
  }
  const charged = Math.min(cost, baton.amount);
  ledger.spend({ holder: baton.grant, amount: charged, key: `${request.key}:spend` });
  const settlement = ledger.settle(baton.grant);
  return { result, grant: baton.grant, cost, charged, overrun: cost - charged, settlement };
}
