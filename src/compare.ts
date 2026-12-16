/**
 * Compares the findings of two runs over the same code.
 *
 * Deciding that two findings describe the same defect takes judgment, so this
 * module only proposes pairs worth judging and counts the decisions it is
 * given. The decisions come from a reviewer and are read from a file.
 */
import { sampleCostUsd, type PassResult, type RunResult } from "./run.ts";
import { found, MERGE_TOLERANCE, normalizePath, type CheckedFinding } from "./verify.ts";

/** One finding, named by its pass and its position in that pass's list in findings.json. */
export interface FindingRef {
  pass: string;
  index: number;
}

export interface Candidate {
  left: FindingRef;
  right: FindingRef;
  /**
   * "overlap": both cite the same file within a few lines of each other.
   * "same-file": both cite the same file, at different places.
   */
  reason: "overlap" | "same-file";
}

export type MatchVerdict = "same" | "related" | "different";

export interface Decision extends Candidate {
  verdict: MatchVerdict;
}

interface Place {
  file: string;
  line: number;
}

/** The places a finding cites whose quotes were found in the file. */
const places = (finding: CheckedFinding): Place[] =>
  finding.evidence
    .filter((e) => found(e.check))
    .map((e) => ({ file: normalizePath(e.file), line: e.check.actualLine ?? e.line }));

function relation(a: Place[], b: Place[]): Candidate["reason"] | null {
  let sameFile = false;
  for (const p of a) {
    for (const q of b) {
      if (p.file !== q.file) continue;
      if (Math.abs(p.line - q.line) <= MERGE_TOLERANCE) return "overlap";
      sameFile = true;
    }
  }
  return sameFile ? "same-file" : null;
}

/**
 * Proposes the pairs a reviewer should judge.
 *
 * Findings in the same pass are paired when they cite the same file. Findings
 * in different passes are paired only when their citations overlap, because
 * the same defect can be reported under two different questions.
 */
export function candidates(left: RunResult, right: RunResult): Candidate[] {
  const pairs: Candidate[] = [];
  for (const a of left.passes) {
    a.findings.forEach((leftFinding, leftIndex) => {
      const leftPlaces = places(leftFinding);
      for (const b of right.passes) {
        b.findings.forEach((rightFinding, rightIndex) => {
          const reason = relation(leftPlaces, places(rightFinding));
          if (reason === null || (a.id !== b.id && reason !== "overlap")) return;
          pairs.push({ left: { pass: a.id, index: leftIndex }, right: { pass: b.id, index: rightIndex }, reason });
        });
      }
    });
  }
  return pairs;
}

export interface SideCounts {
  findings: number;
  /** Reported by the other side too, in the same pass. */
  matched: number;
  /** Reported by the other side under a different pass. */
  matchedInAnotherPass: number;
  /** Not reported by the other side. */
  only: number;
  /** Review verdicts of the findings that have one. */
  byReviewVerdict: Record<string, number>;
  mutants: number;
  /** `null` when a sample's token counts are unknown. */
  costUsd: number | null;
  /** `null` when a sample's duration was not recorded. */
  durationMs: number | null;
  failedSamples: number;
}

export interface PassComparison {
  id: string;
  left: SideCounts | null;
  right: SideCounts | null;
}

export interface Comparison {
  left: { source: string; model: string; effort: string; samplesPerPass: number };
  right: { source: string; model: string; effort: string; samplesPerPass: number };
  /** Proposed pairs that have no decision yet. While this is above zero, the "only" counts are too high. */
  undecidedCandidates: number;
  passes: PassComparison[];
}

const key = (ref: FindingRef): string => `${ref.pass}#${ref.index}`;

function sideCounts(
  pass: PassResult,
  matchedSamePass: Set<string>,
  matchedOtherPass: Set<string>,
): SideCounts {
  const byReviewVerdict: Record<string, number> = {};
  let matched = 0;
  let elsewhere = 0;
  pass.findings.forEach((finding, index) => {
    if (finding.review) byReviewVerdict[finding.review.verdict] = (byReviewVerdict[finding.review.verdict] ?? 0) + 1;
    const id = key({ pass: pass.id, index });
    if (matchedSamePass.has(id)) matched++;
    else if (matchedOtherPass.has(id)) elsewhere++;
  });
  const costs = pass.samples.map(sampleCostUsd);
  const durations = pass.samples.map((s) => s.durationMs ?? null);
  const total = (values: (number | null)[]): number | null =>
    values.some((v) => v === null) ? null : values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  return {
    findings: pass.findings.length,
    matched,
    matchedInAnotherPass: elsewhere,
    only: pass.findings.length - matched - elsewhere,
    byReviewVerdict,
    mutants: pass.mutants.length,
    costUsd: total(costs),
    durationMs: total(durations),
    failedSamples: pass.samples.filter((s) => s.error !== null).length,
  };
}

const describe = (run: RunResult): Comparison["left"] => ({
  source: run.source ?? "savant",
  model: run.model,
  effort: run.effort,
  samplesPerPass: run.samplesPerPass,
});

/**
 * Counts, for each pass, what both runs reported and what only one did.
 *
 * The result holds counts and run settings only: no titles, paths, or quotes.
 */
export function compareRuns(left: RunResult, right: RunResult, decisions: Decision[]): Comparison {
  const decided = new Set(decisions.map((d) => `${key(d.left)}|${key(d.right)}`));
  const undecided = candidates(left, right).filter((c) => !decided.has(`${key(c.left)}|${key(c.right)}`)).length;

  const same = decisions.filter((d) => d.verdict === "same");
  const samePass = same.filter((d) => d.left.pass === d.right.pass);
  const otherPass = same.filter((d) => d.left.pass !== d.right.pass);
  const refs = (list: Decision[], side: "left" | "right"): Set<string> => new Set(list.map((d) => key(d[side])));

  const ids = [...new Set([...left.passes, ...right.passes].map((p) => p.id))];
  return {
    left: describe(left),
    right: describe(right),
    undecidedCandidates: undecided,
    passes: ids.map((id) => {
      const a = left.passes.find((p) => p.id === id);
      const b = right.passes.find((p) => p.id === id);
      return {
        id,
        left: a ? sideCounts(a, refs(samePass, "left"), refs(otherPass, "left")) : null,
        right: b ? sideCounts(b, refs(samePass, "right"), refs(otherPass, "right")) : null,
      };
    }),
  };
}

/** Reads decisions from parsed JSON and drops entries that are not well formed. */
export function readDecisions(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) return [];
  const ref = (value: unknown): FindingRef | null => {
    if (typeof value !== "object" || value === null) return null;
    const { pass, index } = value as Record<string, unknown>;
    return typeof pass === "string" && typeof index === "number" ? { pass, index } : null;
  };
  return raw.flatMap((entry): Decision[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { left, right, reason, verdict } = entry as Record<string, unknown>;
    const l = ref(left);
    const r = ref(right);
    if (!l || !r) return [];
    if (verdict !== "same" && verdict !== "related" && verdict !== "different") return [];
    return [{ left: l, right: r, reason: reason === "same-file" ? "same-file" : "overlap", verdict }];
  });
}
