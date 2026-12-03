/**
 * Checks the model's citations against the real files, then merges findings
 * that several samples of the same pass agree on.
 *
 * A quote that does not appear in the cited file is the cheapest available
 * signal that a finding was invented.
 */
import type { Evidence, Finding, Mutant, Severity, Transition } from "./types.ts";

export type QuoteStatus =
  /** The quote is in the file within LINE_TOLERANCE lines of the cited line. */
  | "exact"
  /** The quote is in the file, but at a different line. */
  | "moved"
  /** The quote is not in the file. */
  | "missing"
  /** The quote is too short to identify a location. */
  | "weak"
  /** The cited file is not in the bundle. */
  | "unknown-file";

export interface QuoteCheck {
  status: QuoteStatus;
  /** Where the quote really is, when it was found. */
  actualLine: number | null;
}

const LINE_TOLERANCE = 2;
/** Shorter quotes, such as "}" or "else {", match almost anywhere. */
const MIN_QUOTE_CHARS = 8;

const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();
export const normalizePath = (file: string): string => file.replace(/^\.\//, "");

/**
 * Looks for `quote` in `file` and reports how close it is to `line`.
 *
 * Whitespace is collapsed and blank lines are ignored on both sides, so a
 * quote still matches when the model changed indentation.
 */
export function checkQuote(
  files: Map<string, string[]>,
  file: string,
  line: number,
  quote: string,
): QuoteCheck {
  const lines = files.get(normalizePath(file));
  if (!lines) return { status: "unknown-file", actualLine: null };

  const wanted = quote.split("\n").map(collapse).filter((l) => l.length > 0);
  if (wanted.join(" ").length < MIN_QUOTE_CHARS) return { status: "weak", actualLine: null };

  const present = lines
    .map((text, i) => ({ number: i + 1, text: collapse(text) }))
    .filter((l) => l.text.length > 0);

  let nearest: number | null = null;
  for (let start = 0; start + wanted.length <= present.length; start++) {
    const matches = wanted.every((w, k) => present[start + k]?.text.includes(w));
    const candidate = present[start]?.number;
    if (!matches || candidate === undefined) continue;
    if (nearest === null || Math.abs(candidate - line) < Math.abs(nearest - line)) {
      nearest = candidate;
    }
  }

  if (nearest === null) return { status: "missing", actualLine: null };
  const status = Math.abs(nearest - line) <= LINE_TOLERANCE ? "exact" : "moved";
  return { status, actualLine: nearest };
}

export const found = (check: QuoteCheck): boolean => check.status === "exact" || check.status === "moved";

export type FindingStatus =
  /** Every citation was found. */
  | "verified"
  /** Some citations were found. */
  | "partial"
  /** No citation was found. */
  | "unverified";

export interface CheckedEvidence extends Evidence {
  check: QuoteCheck;
}

/**
 * The result of checking a finding's reasoning against the code after the run.
 * The quote check only proves the cited lines exist, so this records whether
 * the claim built on them holds.
 */
export interface FindingReview {
  /** "partly" means the core claim is true but a detail or the stated risk is off. */
  verdict: "confirmed" | "partly" | "wrong";
  /** What the review found, including whether the code has changed since. */
  summary: string;
}

export interface CheckedFinding extends Omit<Finding, "evidence"> {
  evidence: CheckedEvidence[];
  status: FindingStatus;
  /** How many samples of the pass reported this finding. */
  agreement: number;
  /** Added to findings.json by hand after a review. A run never sets it. */
  review?: FindingReview;
}

export interface CheckedTransition extends Transition {
  check: QuoteCheck;
}

export interface CheckedMutant extends Mutant {
  check: QuoteCheck;
  agreement: number;
}

export function checkFinding(files: Map<string, string[]>, finding: Finding): CheckedFinding {
  const evidence = finding.evidence.map((e) => ({
    ...e,
    check: checkQuote(files, e.file, e.line, e.quote),
  }));
  const foundCount = evidence.filter((e) => found(e.check)).length;
  const status: FindingStatus =
    foundCount === 0 ? "unverified" : foundCount === evidence.length ? "verified" : "partial";
  return { ...finding, evidence, status, agreement: 1 };
}

export const checkTransition = (
  files: Map<string, string[]>,
  transition: Transition,
): CheckedTransition => ({
  ...transition,
  check: checkQuote(files, transition.file, transition.line, transition.quote),
});

interface Location {
  file: string;
  line: number;
  /** Whether the quote at this place was found in the file. */
  found: boolean;
}

/**
 * Two findings from different samples count as the same when they point here.
 *
 * This is the first citation that was found in the file. A finding with no
 * such citation falls back to the place it claimed, so that two samples
 * inventing the same finding are still counted as one. `samePlace` keeps a
 * claimed place from matching a found one, because otherwise an invented
 * finding would be merged into a real finding on a nearby line.
 */
function primaryLocation(finding: CheckedFinding): Location | null {
  const first = finding.evidence.find((e) => found(e.check)) ?? finding.evidence[0];
  if (!first) return null;
  return {
    file: normalizePath(first.file),
    line: first.check.actualLine ?? first.line,
    found: found(first.check),
  };
}

/** Lines this close are treated as the same place when merging samples. */
export const MERGE_TOLERANCE = 3;

const samePlace = (a: Location | null, b: Location | null): boolean =>
  a !== null &&
  b !== null &&
  a.found === b.found &&
  a.file === b.file &&
  Math.abs(a.line - b.line) <= MERGE_TOLERANCE;

const STATUS_ORDER: Record<FindingStatus, number> = { verified: 0, partial: 1, unverified: 2 };
const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Merges the findings of several samples of one pass.
 *
 * The model samples at temperature 1, so two runs differ. A finding that more
 * than one sample reports is more likely to be real. Matching uses the first
 * verified citation only, which is a heuristic: two different defects that
 * cite the same line first are merged into one.
 */
export function mergeFindings(samples: CheckedFinding[][]): CheckedFinding[] {
  const merged: { finding: CheckedFinding; location: Location | null; samples: Set<number> }[] = [];

  samples.forEach((findings, sampleIndex) => {
    for (const finding of findings) {
      const location = primaryLocation(finding);
      const existing = merged.find((m) => samePlace(m.location, location));
      if (existing) existing.samples.add(sampleIndex);
      else merged.push({ finding, location, samples: new Set([sampleIndex]) });
    }
  });

  return merged
    .map((m) => ({ ...m.finding, agreement: m.samples.size }))
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        b.agreement - a.agreement ||
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    );
}

/** Checks that each mutant's `original` text exists, and merges identical mutants across samples. */
export function mergeMutants(files: Map<string, string[]>, samples: Mutant[][]): CheckedMutant[] {
  const merged: { mutant: CheckedMutant; samples: Set<number> }[] = [];

  samples.forEach((mutants, sampleIndex) => {
    for (const mutant of mutants) {
      const check = checkQuote(files, mutant.file, mutant.line, mutant.original);
      const line = check.actualLine ?? mutant.line;
      const existing = merged.find(
        (m) =>
          normalizePath(m.mutant.file) === normalizePath(mutant.file) &&
          Math.abs((m.mutant.check.actualLine ?? m.mutant.line) - line) <= MERGE_TOLERANCE &&
          collapse(m.mutant.mutant) === collapse(mutant.mutant),
      );
      if (existing) existing.samples.add(sampleIndex);
      else merged.push({ mutant: { ...mutant, check, agreement: 1 }, samples: new Set([sampleIndex]) });
    }
  });

  return merged
    .map((m) => ({ ...m.mutant, agreement: m.samples.size }))
    .sort((a, b) => b.agreement - a.agreement || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}
