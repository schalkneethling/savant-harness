/** Renders a run as a Markdown report. */
import type { MutantOutcome } from "./mutants.ts";
import { sampleCostUsd, type PassResult, type RunResult } from "./run.ts";
import type { CheckedEvidence, CheckedFinding, CheckedMutant, FindingReview, QuoteCheck } from "./verify.ts";

const number = (value: number): string => value.toLocaleString("en-US");
const plural = (count: number, noun: string): string => `${number(count)} ${noun}${count === 1 ? "" : "s"}`;
const dollars = (value: number): string => `$${value.toFixed(4)}`;
/** Keeps model-written text from breaking a table row. */
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const code = (text: string): string => `\`${text.replace(/`/g, "'").replace(/\s*\n\s*/g, " ⏎ ")}\``;

function citation(check: QuoteCheck): string {
  switch (check.status) {
    case "exact":
      return "quote found";
    case "moved":
      return `quote found at line ${check.actualLine}, not the cited line`;
    case "missing":
      return "**quote not in file**";
    case "weak":
      return "quote too short to check";
    case "unknown-file":
      return "**file not in bundle**";
  }
}

const evidenceLine = (e: CheckedEvidence): string =>
  `- ${e.role}: \`${e.file}:${e.line}\` (${citation(e.check)})\n  ${code(e.quote)}`;

export const REVIEW_LABEL: Record<FindingReview["verdict"], string> = {
  confirmed: "confirmed",
  partly: "partly right",
  wrong: "wrong",
};

function findingBlock(finding: CheckedFinding, samples: number): string {
  return [
    `### ${finding.title}`,
    "",
    `Severity ${finding.severity}. Citations ${finding.status}. Reported by ${finding.agreement} of ${samples} samples. Category \`${finding.category}\`.`,
    "",
    finding.explanation,
    "",
    ...(finding.review ? [`Review: ${REVIEW_LABEL[finding.review.verdict]}. ${finding.review.summary}`, ""] : []),
    ...finding.evidence.map(evidenceLine),
    "",
    `Suggested fix: ${finding.suggested_fix}`,
  ].join("\n");
}

function passUsage(result: PassResult): { tokens: string; cost: string; cached: string } {
  const usages = result.samples.flatMap((s) => (s.usage ? [s.usage] : []));
  // A streamed response may carry no usage, in which case cost cannot be computed.
  if (usages.length < result.samples.length) return { tokens: "not reported", cost: "unknown", cached: "unknown" };
  const prompt = usages.reduce((sum, u) => sum + u.prompt_tokens, 0);
  const cached = usages.reduce((sum, u) => sum + u.cached_tokens, 0);
  const completion = usages.reduce((sum, u) => sum + u.completion_tokens, 0);
  return {
    tokens: `${number(prompt)} in, ${number(completion)} out`,
    cost: dollars(result.samples.reduce((sum, s) => sum + (sampleCostUsd(s) ?? 0), 0)),
    cached: prompt === 0 ? "0%" : `${Math.round((cached / prompt) * 100)}%`,
  };
}

function summaryTable(run: RunResult): string {
  const rows = run.passes.map((result) => {
    const failed = result.samples.filter((s) => s.error !== null).length;
    const count =
      result.kind === "mutants"
        ? plural(result.mutants.length, "mutant")
        : result.kind === "canaries"
          ? `${result.canaries.filter((c) => c.recalledBy > 0).length} of ${result.canaries.length} markers`
          : plural(result.findings.length, "finding");
    const verified = result.findings.filter((f) => f.status === "verified").length;
    const usage = passUsage(result);
    return `| ${result.title} | ${count} | ${verified} | ${failed} | ${usage.tokens} | ${usage.cached} | ${usage.cost} |`;
  });
  return [
    "| Pass | Results | Fully cited findings | Failed samples | Tokens | Input from cache | Cost |",
    "|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

function mutantRow(mutant: CheckedMutant, samples: number): string {
  return `| \`${mutant.file}:${mutant.line}\` | ${code(mutant.original)} | ${code(mutant.mutant)} | ${cell(mutant.why_survives)} | ${cell(mutant.missing_assertion)} | ${citation(mutant.check)} | ${mutant.agreement} of ${samples} |`;
}

function passSection(result: PassResult, samples: number): string {
  const parts = [`## ${result.title}`, ""];
  if (result.note) parts.push(`> ${result.note}`, "");

  for (const sample of result.samples) {
    if (sample.error !== null) parts.push(`> Sample ${sample.index + 1} failed: ${sample.error}`, "");
  }

  if (result.kind === "canaries") {
    parts.push(
      "Each marker file sits at a known depth in the prompt, where 0% is the start and 100% is the end. A marker the model fails to return shows where recall drops.",
      "",
      "| Marker | Depth in prompt | Recalled by |",
      "|---|---|---|",
      ...result.canaries.map(
        (c) => `| ${c.name} | ${Math.round(c.depth * 100)}% | ${c.recalledBy} of ${samples} samples |`,
      ),
      "",
    );
  }

  for (const machine of result.machines) {
    parts.push(
      `### State machine: ${machine.entity}`,
      "",
      `States: ${machine.states.map((s) => `\`${s}\``).join(", ")}`,
      "",
      "| From | To | Trigger | Where | Citation |",
      "|---|---|---|---|---|",
      ...machine.transitions.map(
        (t) => `| ${cell(t.from)} | ${cell(t.to)} | ${cell(t.trigger)} | \`${t.file}:${t.line}\` | ${citation(t.check)} |`,
      ),
      "",
    );
  }

  if (result.kind === "mutants" && result.mutants.length > 0) {
    parts.push(
      "These are predictions. Run the `mutants` command to apply each one and run the tests.",
      "",
      "| Where | Original | Mutant | Why it would survive | Missing assertion | Citation | Agreement |",
      "|---|---|---|---|---|---|---|",
      ...result.mutants.map((m) => mutantRow(m, samples)),
      "",
    );
  }

  for (const finding of result.findings) parts.push(findingBlock(finding, samples), "");

  const empty =
    result.findings.length === 0 && result.mutants.length === 0 && result.machines.length === 0 && result.canaries.length === 0;
  if (empty) parts.push("Nothing was reported.", "");

  return parts.join("\n");
}

export function renderReport(run: RunResult): string {
  return [
    "# Whole-codebase analysis report",
    "",
    `Codebase \`${run.root}\`, analyzed ${run.createdAt} with \`${run.model}\` at \`${run.effort}\` reasoning effort, ${run.samplesPerPass} samples per pass.`,
    "",
    `The bundle held ${number(run.bundle.files)} files, an estimated ${number(run.bundle.estimatedTokens)} tokens. ${number(run.bundle.skipped)} files were skipped.`,
    "",
    "## How to read this report",
    "",
    "Every finding cites files, lines, and quotes. A script checked each quote against the real file. \"Citations verified\" means every quote exists in the cited file. It does not mean the finding's reasoning is correct, so treat verified findings as worth reading and unverified ones as likely invented.",
    "",
    "The model samples with randomness, so each pass ran more than once. A finding reported by more samples is more likely to be real.",
    "",
    "## Summary",
    "",
    summaryTable(run),
    "",
    ...run.passes.map((result) => passSection(result, run.samplesPerPass)),
  ].join("\n");
}

export function renderMutantReport(mutants: CheckedMutant[], outcomes: MutantOutcome[]): string {
  const count = (status: MutantOutcome["status"]): number => outcomes.filter((o) => o.status === status).length;
  const ran = count("survived") + count("killed") + count("timeout");
  const rows = mutants.map((mutant, i) => {
    const outcome = outcomes[i];
    return `| \`${mutant.file}:${mutant.line}\` | ${code(mutant.original)} | ${code(mutant.mutant)} | ${outcome?.status ?? "not run"} | ${cell(outcome?.detail ?? "")} |`;
  });
  return [
    "# Mutation predictions checked against the test suite",
    "",
    `The model predicted that ${mutants.length} changes would go unnoticed by the tests. ${ran} could be applied and run.`,
    "",
    "| Outcome | Count | Meaning |",
    "|---|---|---|",
    `| survived | ${count("survived")} | Tests passed with the change applied. The prediction was right, and the tests may have a gap: a change that alters no behavior also survives. |`,
    `| killed | ${count("killed")} | Tests failed with the change applied. The prediction was wrong, or the change was not valid code. |`,
    `| timeout | ${count("timeout")} | Tests exceeded the time limit. |`,
    `| not-applied | ${count("not-applied")} | The original text was not found, so nothing ran. |`,
    "",
    ran === 0 ? "" : `Prediction accuracy: ${count("survived")} of ${ran} (${Math.round((count("survived") / ran) * 100)}%).`,
    "",
    "| Where | Original | Mutant | Outcome | Detail |",
    "|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}
