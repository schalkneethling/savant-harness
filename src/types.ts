/** Shapes the model is asked to return. They mirror the JSON Schemas in schemas.ts. */

export type Severity = "high" | "medium" | "low";

/** One place in the codebase that supports a finding. */
export interface Evidence {
  file: string;
  line: number;
  /** Verbatim text of the cited line(s), without the line-number prefix. */
  quote: string;
  /** What this location shows, for example "the convention" or "the violation". */
  role: string;
}

export interface Finding {
  title: string;
  category: string;
  severity: Severity;
  explanation: string;
  evidence: Evidence[];
  suggested_fix: string;
}

export interface Transition {
  from: string;
  to: string;
  trigger: string;
  file: string;
  line: number;
  quote: string;
}

export interface StateMachine {
  entity: string;
  states: string[];
  transitions: Transition[];
}

/** A code change the model predicts no existing test would catch. */
export interface Mutant {
  file: string;
  line: number;
  original: string;
  mutant: string;
  why_survives: string;
  nearest_test_file: string;
  nearest_test_line: number;
  missing_assertion: string;
  severity: Severity;
}

export interface CanaryAnswer {
  name: string;
  value: string;
}

/** Token counts for one model in an agent session, in the four buckets Claude's API bills separately. */
export interface AgentUsage {
  /** Input that was neither read from nor written to the prompt cache. */
  inputTokens: number;
  /** Input written to the cache with a five-minute lifetime. */
  cacheWrite5mTokens: number;
  /** Input written to the cache with a one-hour lifetime. */
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  /** Output, thinking included. */
  outputTokens: number;
}

/** What an agent session reported about itself, beyond the fields every sample has. */
export interface AgentSampleStats {
  /** Usage per model id. A session can use a second model for its own bookkeeping. */
  modelUsage: Record<string, AgentUsage>;
  /** Requests the agent made to the model, which is one per turn of its tool loop. */
  requests: number;
  /** The largest prompt of any single request, in tokens. */
  largestPromptTokens: number;
  /** Claude Code's own cost estimate at list prices, kept to cross-check ours. */
  cliCostUsd: number | null;
  /** Duration as Claude Code measured it, and the part of it spent waiting on the API. */
  cliDurationMs: number | null;
  apiDurationMs: number | null;
  /** Times Claude Code retried a failed API request. */
  apiRetries: number;
  /** Rate-limit notices that did not say "allowed". */
  rateLimitWarnings: number;
  /** Paths outside the agent's directory whose tool call returned an answer. Any entry fails the sample. */
  outsidePaths: string[];
  /** Paths outside the agent's directory whose tool call returned an error, so the agent saw nothing. */
  refusedOutsidePaths: string[];
  /** Reads of a file Claude Code wrote to hold an earlier tool answer of the same session that was too long to show. */
  ownOutputReads: number;
  /** Tool calls Claude Code refused. */
  permissionDenials: number;
}

/** Token counts as the Chat Completions API reports them in `usage`. */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  reasoning_tokens: number;
}
