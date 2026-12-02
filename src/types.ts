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

/** Token counts as the Chat Completions API reports them in `usage`. */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  reasoning_tokens: number;
}
