/**
 * Estimates what an agent session would cost at Claude's list prices.
 *
 * The agent runs on a subscription that does not bill per token, so this is
 * what an API customer would pay for the same tokens, not what was paid.
 */
/** US dollars per one million tokens. */
export interface Rates {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

export interface ModelPrice {
  rates: Rates;
  /** Some models charge more for every token of a request whose prompt exceeds a size. */
  longPrompt?: { overTokens: number; rates: Rates };
}

/** From https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-03. */
export const PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { rates: { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 } },
  "claude-sonnet-5-5": { rates: { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 } },
  "claude-haiku-5-5": {
    rates: { input: 0.1, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01, output: 0.5 },
    longPrompt: {
      overTokens: 100_000,
      rates: { input: 0.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05, output: 2.5 },
    },
  },
};

/** The prompt of one request to the model, by how each part is billed. */
export interface RequestUsage {
  inputTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
}

/** Every token of a request's prompt, cached or not. */
export const promptTokens = (request: RequestUsage): number =>
  request.inputTokens + request.cacheWrite5mTokens + request.cacheWrite1hTokens + request.cacheReadTokens;

const promptCost = (request: RequestUsage, rates: Rates): number =>
  (request.inputTokens * rates.input +
    request.cacheWrite5mTokens * rates.cacheWrite5m +
    request.cacheWrite1hTokens * rates.cacheWrite1h +
    request.cacheReadTokens * rates.cacheRead) /
  1_000_000;

/**
 * Cost of one model's usage in a session, or `null` for a model with no listed price.
 *
 * Each request's prompt is priced at the rates for its own size, which is
 * exact. Output is reported for the whole session only, so it is split
 * between the normal and the long-prompt rates by the share of prompt tokens
 * that long requests sent. On four real Haiku sessions that share was within
 * 0.05 of the one Claude Code's own cost figure implies.
 */
export function agentCostUsd(model: string, requests: RequestUsage[], outputTokens: number): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const long = price.longPrompt;
  const isLong = (request: RequestUsage): boolean => long !== undefined && promptTokens(request) > long.overTokens;

  let cost = 0;
  let allTokens = 0;
  let longTokens = 0;
  for (const request of requests) {
    cost += promptCost(request, long && isLong(request) ? long.rates : price.rates);
    allTokens += promptTokens(request);
    if (isLong(request)) longTokens += promptTokens(request);
  }
  const longShare = allTokens === 0 ? 0 : longTokens / allTokens;
  const outputRate = (1 - longShare) * price.rates.output + longShare * (long?.rates.output ?? price.rates.output);
  return cost + (outputTokens * outputRate) / 1_000_000;
}
