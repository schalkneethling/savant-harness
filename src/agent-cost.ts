/**
 * Estimates what an agent session would cost at Claude's list prices.
 *
 * The agent runs on a subscription that does not bill per token, so this is
 * what an API customer would pay for the same tokens, not what was paid.
 */
import type { AgentUsage } from "./types.ts";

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

const at = (usage: AgentUsage, rates: Rates): number =>
  (usage.inputTokens * rates.input +
    usage.cacheWrite5mTokens * rates.cacheWrite5m +
    usage.cacheWrite1hTokens * rates.cacheWrite1h +
    usage.cacheReadTokens * rates.cacheRead +
    usage.outputTokens * rates.output) /
  1_000_000;

/**
 * Cost of one model's usage in a session, or `null` for a model with no listed price.
 *
 * `longPromptShare` is the share of the session's prompt tokens that were sent
 * in requests over the model's long-prompt size, from 0 to 1. The session
 * reports usage as totals, not per request, so that share of every bucket is
 * priced at the long-prompt rates. This is exact for input and approximate for
 * output, which is not reported per request.
 */
export function agentCostUsd(model: string, usage: AgentUsage, longPromptShare: number): number | null {
  const price = PRICES[model];
  if (!price) return null;
  if (!price.longPrompt) return at(usage, price.rates);
  return (1 - longPromptShare) * at(usage, price.rates) + longPromptShare * at(usage, price.longPrompt.rates);
}

/** The long-prompt size for a model, or `null` when its price does not depend on prompt size. */
export const longPromptTokens = (model: string): number | null => PRICES[model]?.longPrompt?.overTokens ?? null;
