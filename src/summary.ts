/**
 * Reduces a run to numbers that are safe to publish.
 *
 * The audited code may have unfixed problems, so a summary holds counts, token
 * usage, durations, and settings only. Every field is copied by name, which
 * means a new field on a finding cannot reach a summary by accident.
 */
import type { MutantOutcome } from "./mutants.ts";
import { sampleCostUsd, type PassResult, type RunResult, type SampleRecord } from "./run.ts";
import type { AgentSampleStats } from "./types.ts";

type Counts = Record<string, number>;

const countBy = <T>(items: T[], keyOf: (item: T) => string | null): Counts => {
  const counts: Counts = {};
  for (const item of items) {
    const k = keyOf(item);
    if (k !== null) counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
};

/** The agent's numbers without the paths its tool calls named. */
const agentStats = (stats: AgentSampleStats) => ({
  modelUsage: stats.modelUsage,
  requests: stats.requests,
  largestPromptTokens: stats.largestPromptTokens,
  cliCostUsd: stats.cliCostUsd,
  cliDurationMs: stats.cliDurationMs,
  apiDurationMs: stats.apiDurationMs,
  apiRetries: stats.apiRetries,
  rateLimitWarnings: stats.rateLimitWarnings,
  outsidePaths: stats.outsidePaths.length,
  // Runs made before this field was recorded have none.
  refusedOutsidePaths: stats.refusedOutsidePaths?.length ?? 0,
  ownOutputReads: stats.ownOutputReads ?? 0,
  permissionDenials: stats.permissionDenials,
});

const sampleSummary = (sample: SampleRecord) => ({
  index: sample.index,
  finishReason: sample.finishReason,
  usage: sample.usage,
  error: sample.error,
  durationMs: sample.durationMs ?? null,
  costUsd: sampleCostUsd(sample),
  ...(sample.agent ? { agent: agentStats(sample.agent) } : {}),
});

function passSummary(pass: PassResult) {
  return {
    id: pass.id,
    title: pass.title,
    kind: pass.kind,
    samples: pass.samples.map(sampleSummary),
    findings: {
      total: pass.findings.length,
      byQuoteCheck: countBy(pass.findings, (f) => f.status),
      bySamplesAgreeing: countBy(pass.findings, (f) => String(f.agreement)),
      bySeverity: countBy(pass.findings, (f) => f.severity),
      byReviewVerdict: countBy(pass.findings, (f) => f.review?.verdict ?? null),
    },
    ...(pass.kind === "mutants"
      ? { mutants: { total: pass.mutants.length, bySamplesAgreeing: countBy(pass.mutants, (m) => String(m.agreement)) } }
      : {}),
    ...(pass.kind === "state-machines" ? { lifecycles: pass.machines.length } : {}),
    ...(pass.kind === "canaries"
      ? { markers: { total: pass.canaries.length, bySamplesRecalling: countBy(pass.canaries, (c) => String(c.recalledBy)) } }
      : {}),
  };
}

export interface SummaryExtras {
  /** From skipped.json. */
  skipped?: { reason: string }[];
  /** From mutants.json, when the predictions were checked against the tests. */
  mutantOutcomes?: MutantOutcome[];
}

export function summarizeRun(run: RunResult, extras: SummaryExtras = {}) {
  return {
    source: run.source ?? "savant",
    model: run.model,
    effort: run.effort,
    samplesPerPass: run.samplesPerPass,
    createdAt: run.createdAt,
    bundle: run.bundle,
    ...(extras.skipped ? { skippedByReason: countBy(extras.skipped, (s) => s.reason) } : {}),
    passes: run.passes.map(passSummary),
    ...(extras.mutantOutcomes ? { mutantOutcomes: countBy(extras.mutantOutcomes, (o) => o.status) } : {}),
  };
}
