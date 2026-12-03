/**
 * Runs the passes against a packed bundle and turns raw answers into checked results.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { complete, costUsd, type ClientOptions, type CompletionResult } from "./client.ts";
import { fileIndex, type Bundle, type GitState, type PackOptions } from "./pack.ts";
import { buildRequest, type Pass, type RequestSettings } from "./passes.ts";
import { parseAnswer, type ParsedAnswer, type PassKind } from "./schemas.ts";
import type { AgentSampleStats, Usage } from "./types.ts";
import {
  checkFinding,
  checkTransition,
  mergeFindings,
  mergeMutants,
  type CheckedFinding,
  type CheckedMutant,
  type CheckedTransition,
} from "./verify.ts";

export interface SampleRecord {
  index: number;
  /** `null` when the sample produced a usable answer. */
  error: string | null;
  finishReason: string | null;
  usage: Usage | null;
  /** Wall-clock time from sending the request to reading its answer, retries included. Absent in runs made before it was recorded. */
  durationMs?: number;
  /** Set by a runner that prices its own tokens. When absent, the cost is worked out from `usage` at SubQ's rates. */
  costUsd?: number;
  /** Set only for a sample an agent produced. */
  agent?: AgentSampleStats;
}

/** What one sample cost, or `null` when its token counts are unknown. */
export const sampleCostUsd = (sample: SampleRecord): number | null =>
  sample.costUsd ?? (sample.usage ? costUsd(sample.usage) : null);

export interface CheckedMachine {
  entity: string;
  states: string[];
  transitions: CheckedTransition[];
}

export interface CanaryResult {
  name: string;
  /** Position in the bundle from 0 (start) to 1 (end). */
  depth: number;
  /** Number of samples that returned the exact value. */
  recalledBy: number;
}

export interface PassResult {
  id: string;
  title: string;
  kind: PassKind;
  samples: SampleRecord[];
  findings: CheckedFinding[];
  machines: CheckedMachine[];
  mutants: CheckedMutant[];
  canaries: CanaryResult[];
  /** Set when this pass was analyzed apart from the rest of the run, for example against a later snapshot. */
  note?: string;
}

export interface RunResult {
  /** Which approach produced the run. Absent in runs made before the agent baseline existed, which are all "savant". */
  source?: "savant" | "agent";
  root: string;
  model: string;
  /** The effort setting as the model's own interface names it. */
  effort: string;
  samplesPerPass: number;
  createdAt: string;
  bundle: { files: number; estimatedTokens: number; skipped: number };
  passes: PassResult[];
}

/** Written next to the results so the `mutants` command knows which files were analyzed. */
export interface Manifest {
  root: string;
  files: string[];
  /** The commit the files were read at. `null` when the root is not in a git repository. Absent in older runs. */
  git?: GitState | null;
  /** The options the bundle was packed with, so a later run can pack the same files. Absent in older runs. */
  packOptions?: PackOptions;
}

export interface RunOptions {
  outDir: string;
  passes: Pass[];
  samples: number;
  settings: RequestSettings;
  client: ClientOptions;
  log: (message: string) => void;
}

/** Explains an answer that cannot be used, or returns `null` when it can. */
function unusableReason(result: CompletionResult): string | null {
  if (result.content !== null) return null;
  // The docs describe this case: reasoning shares max_tokens with the answer,
  // and retrying with the same parameters gives the same result.
  return result.finishReason === "length"
    ? "Reasoning used all of max_tokens before the answer began. Raise --max-tokens or lower --effort."
    : "The response had no content.";
}

/** Checks the answers of one pass against the bundle's files and merges its samples. */
export function combine(bundle: Bundle, target: Pass, answers: ParsedAnswer[], samples: SampleRecord[]): PassResult {
  const files = fileIndex(bundle);
  // Machines from different samples are not merged, because matching states by
  // name across samples is unreliable. The first sample's machines are kept.
  const machines = (answers[0]?.machines ?? []).map((machine) => ({
    ...machine,
    transitions: machine.transitions.map((t) => checkTransition(files, t)),
  }));
  return {
    id: target.id,
    title: target.title,
    kind: target.kind,
    samples,
    findings: mergeFindings(answers.map((a) => a.findings.map((f) => checkFinding(files, f)))),
    machines,
    mutants: mergeMutants(files, answers.map((a) => a.mutants)),
    canaries:
      target.kind === "canaries"
        ? bundle.canaries.map((canary) => ({
            name: canary.name,
            depth: canary.depth,
            recalledBy: answers.filter((a) =>
              a.canaries.some((c) => c.name === canary.name && c.value === canary.value),
            ).length,
          }))
        : [],
  };
}

export async function runPasses(bundle: Bundle, options: RunOptions): Promise<RunResult> {
  const rawDir = path.join(options.outDir, "raw");
  await mkdir(rawDir, { recursive: true });

  const results: PassResult[] = [];
  // Requests run one at a time. The first one pays the full input price and
  // the rest can then be served from the cached prefix.
  for (const target of options.passes) {
    const request = buildRequest(bundle.text, target, options.settings);
    const answers: ParsedAnswer[] = [];
    const samples: SampleRecord[] = [];

    for (let index = 0; index < options.samples; index++) {
      options.log(`${target.id}: sample ${index + 1} of ${options.samples}`);
      const record: SampleRecord = { index, error: null, finishReason: null, usage: null };
      const started = performance.now();
      try {
        const result = await complete(request, options.client);
        record.finishReason = result.finishReason;
        record.usage = result.usage;
        await writeFile(
          path.join(rawDir, `${target.id}-${index + 1}.json`),
          JSON.stringify(result, null, 2),
        );
        record.error = unusableReason(result);
        if (result.content !== null) {
          try {
            answers.push(parseAnswer(result.content));
          } catch {
            record.error =
              result.finishReason === "length"
                ? "The answer was cut off at max_tokens, so its JSON is incomplete. Raise --max-tokens."
                : "The answer was not valid JSON.";
          }
        }
      } catch (error) {
        record.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
      record.durationMs = Math.round(performance.now() - started);
      if (record.error !== null) options.log(`${target.id}: sample ${index + 1} failed. ${record.error}`);
      samples.push(record);
    }
    results.push(combine(bundle, target, answers, samples));
  }

  return {
    source: "savant",
    root: bundle.root,
    model: options.settings.model,
    effort: options.settings.effort,
    samplesPerPass: options.samples,
    createdAt: new Date().toISOString(),
    bundle: {
      files: bundle.files.length,
      estimatedTokens: bundle.estimatedTokens,
      skipped: bundle.skipped.length,
    },
    passes: results,
  };
}
