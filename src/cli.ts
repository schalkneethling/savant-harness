#!/usr/bin/env node
/** Command-line entry point. Run `node src/cli.ts help` for usage. */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  CONTEXT_WINDOW_TOKENS,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  RATES,
  type ClientOptions,
  type ReasoningEffort,
} from "./client.ts";
import { AGENT_EFFORTS, runAgentPasses, type AgentEffort } from "./agent.ts";
import { candidates, compareRuns, readDecisions } from "./compare.ts";
import { verifyMutants, type MutantOutcome } from "./mutants.ts";
import { CANARY_DIR, estimateTokens, gitState, packCodebase, type Bundle, type PackOptions } from "./pack.ts";
import { buildRequest, CANARY_PASS, changeImpactPass, PASSES, type Pass, type RequestSettings } from "./passes.ts";
import { renderHtmlReport } from "./html-report.ts";
import { renderMutantReport, renderReport } from "./report.ts";
import { runPasses, type Manifest, type RunResult } from "./run.ts";
import { summarizeRun } from "./summary.ts";
import { parseBundle, treeDifferences, unpackBundle } from "./unpack.ts";

/**
 * Node's built-in fetch ends a response on its own after this long without
 * data (measured on Node 26: "terminated", UND_ERR_BODY_TIMEOUT at 300 s), so
 * a longer --stall-timeout could never take effect.
 */
const FETCH_BODY_TIMEOUT_SECONDS = 300;

const USAGE = `
savant-harness: whole-codebase analysis with SubQ Savant

Commands
  pack <dir>             Pack a codebase and print its size and estimated cost. Sends nothing.
  run <dir>              Pack a codebase, run the analysis passes, and write a report.
  mutants <run-dir>      Apply each predicted mutant from a run and execute the tests.
  html <run-dir>         Write a run's results as one HTML page, report.html.
  unpack <run-dir>       Write the files of a run's bundle.txt to a directory. Needs --tree.
  agent <run-dir>        Run the passes through a Claude Code agent that searches those files.
  compare <run> <run>    Pair up the findings of two runs and count what each side reported.
  summarize <run-dir>    Print a run as counts and token usage only, safe to publish.
  passes                 List the available passes.

Options for pack and run
  --include <glob>       Only pack files matching this glob. Repeatable.
  --exclude <glob>       Skip files matching this glob. Repeatable.
  --max-file-kb <n>      Skip files larger than this. Default 512.
  --canaries <n>         Add n marker files to measure recall by position. Default 0.
  --out <dir>            Output directory. Default savant-runs/<timestamp>.

Options for run
  --passes <ids>         Comma-separated pass ids. Default: all.
  --change <text>        Describe a planned change to add the change-impact pass.
  --samples <n>          Requests per pass. Default 2.
  --effort <level>       low, high, or max. Default max.
                         For agent: low, medium, high, xhigh, or max. Default high.
  --max-tokens <n>       Cap on reasoning plus answer tokens per request. Default 200000.
  --dry-run              Write the requests to disk without sending them.
  --no-stream            Wait for one JSON response instead of streaming.
  --stall-timeout <s>    Retry a streamed request after this many seconds without data.
                         Default 240, at most ${FETCH_BODY_TIMEOUT_SECONDS}.
  --store                Let SubQ store the request and response. Default: not stored.
  --model <id>           Default ${DEFAULT_MODEL}. Required for agent.
  --base-url <url>       Default ${DEFAULT_BASE_URL}.

Options for unpack and agent
  --tree <dir>           The directory that holds the bundle's files. unpack writes it,
                         and agent searches it after checking that it matches the bundle.

Options for agent (also --passes, --change, --samples, --effort, --model, --out)
  --claude-bin <path>    The Claude Code executable. Default claude.
  --sample-timeout <m>   Stop a sample after this many minutes. Default 90.

Options for compare
  --matches <file>       Decisions on the pairs in candidates.json, as JSON.
  --out <dir>            Where to write candidates.json and comparison.json. Required.

Options for mutants
  --test <command>       Required. Shell command that exits 0 when the tests pass.
  --timeout <seconds>    Time limit per test run. Default 300.
  --limit <n>            Check only the first n mutants.

The API key is read from the SUBQ_API_KEY environment variable.
`;

class UsageError extends Error {}

const options = {
  include: { type: "string", multiple: true, default: [] as string[] },
  exclude: { type: "string", multiple: true, default: [] as string[] },
  "max-file-kb": { type: "string", default: "512" },
  canaries: { type: "string", default: "0" },
  out: { type: "string" },
  passes: { type: "string" },
  change: { type: "string" },
  samples: { type: "string", default: "2" },
  effort: { type: "string" },
  "max-tokens": { type: "string", default: "200000" },
  "dry-run": { type: "boolean", default: false },
  stream: { type: "boolean", default: true },
  "stall-timeout": { type: "string", default: "240" },
  store: { type: "boolean", default: false },
  model: { type: "string" },
  tree: { type: "string" },
  "claude-bin": { type: "string", default: "claude" },
  "sample-timeout": { type: "string", default: "90" },
  matches: { type: "string" },
  "base-url": { type: "string", default: process.env.SUBQ_BASE_URL ?? DEFAULT_BASE_URL },
  test: { type: "string" },
  timeout: { type: "string", default: "300" },
  limit: { type: "string" },
} as const;

type Flags = ReturnType<typeof parseFlags>["values"];

function parseFlags(args: string[]) {
  return parseArgs({ args, options, allowPositionals: true, allowNegative: true });
}

function positiveInteger(value: string, flag: string, minimum = 1): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new UsageError(`${flag} must be a whole number of at least ${minimum}, but got "${value}".`);
  }
  return parsed;
}

function effortFlag(value: string): ReasoningEffort {
  if (value === "low" || value === "high" || value === "max") return value;
  throw new UsageError(`--effort must be low, high, or max, but got "${value}".`);
}

function stallTimeoutFlag(value: string): number {
  const seconds = positiveInteger(value, "--stall-timeout");
  if (seconds > FETCH_BODY_TIMEOUT_SECONDS) {
    throw new UsageError(
      `--stall-timeout must be at most ${FETCH_BODY_TIMEOUT_SECONDS}, because Node's fetch ends a silent response at that point itself, but got "${value}".`,
    );
  }
  return seconds;
}

const log = (message: string): void => {
  process.stderr.write(`${message}\n`);
};

const number = (value: number): string => value.toLocaleString("en-US");

const packOptionsFor = (flags: Flags): PackOptions => ({
  include: flags.include,
  exclude: flags.exclude,
  maxFileBytes: positiveInteger(flags["max-file-kb"], "--max-file-kb") * 1024,
  canaries: positiveInteger(flags.canaries, "--canaries", 0),
});

async function pack(dir: string, flags: Flags): Promise<Bundle> {
  const bundle = await packCodebase(dir, packOptionsFor(flags));
  if (bundle.files.length === 0) throw new UsageError(`No files to pack in ${bundle.root}.`);
  return bundle;
}

function describeBundle(bundle: Bundle, requests: number): string {
  const millions = bundle.estimatedTokens / 1_000_000;
  const first = millions * RATES.input;
  const later = millions * RATES.cachedInput;
  return [
    `Packed ${number(bundle.files.length)} files from ${bundle.root}.`,
    `Skipped ${number(bundle.skipped.length)} files (generated, binary, oversized, or likely to hold secrets).`,
    `Estimated ${number(bundle.estimatedTokens)} input tokens, at four characters per token. The real count comes back with each response.`,
    `Estimated input cost: $${first.toFixed(4)} for the first request, then $${later.toFixed(4)} for each later one if the prompt cache is used.`,
    requests > 0
      ? `This run sends ${requests} requests, so input costs about $${(first + later * (requests - 1)).toFixed(4)} before output tokens.`
      : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

const outDirFor = (flags: Flags): string =>
  path.resolve(flags.out ?? path.join("savant-runs", new Date().toISOString().replace(/[:.]/g, "-")));

async function writeBundle(outDir: string, bundle: Bundle, packOptions: PackOptions): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const manifest: Manifest = {
    root: bundle.root,
    files: bundle.files.map((f) => f.path),
    git: gitState(bundle.root),
    packOptions,
  };
  await writeFile(path.join(outDir, "bundle.txt"), bundle.text);
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeFile(path.join(outDir, "skipped.json"), JSON.stringify(bundle.skipped, null, 2));
}

async function packCommand(dir: string, flags: Flags): Promise<void> {
  const bundle = await pack(dir, flags);
  const outDir = outDirFor(flags);
  await writeBundle(outDir, bundle, packOptionsFor(flags));
  log(describeBundle(bundle, 0));
  log(`Wrote the bundle to ${outDir}.`);
}

function selectPasses(flags: Flags, bundle: Bundle): Pass[] {
  const available = [...PASSES];
  if (flags.change) available.push(changeImpactPass(flags.change));
  if (bundle.canaries.length > 0) available.push(CANARY_PASS);
  if (!flags.passes) return available;

  return flags.passes.split(",").map((id) => {
    const found = available.find((p) => p.id === id.trim());
    if (!found) {
      throw new UsageError(
        `Unknown pass "${id.trim()}". Available: ${available.map((p) => p.id).join(", ")}. ` +
          "The change-impact pass needs --change and the canary-recall pass needs --canaries.",
      );
    }
    return found;
  });
}

async function runCommandLine(dir: string, flags: Flags): Promise<void> {
  const bundle = await pack(dir, flags);
  const passes = selectPasses(flags, bundle);
  const samples = positiveInteger(flags.samples, "--samples");
  const maxTokens = positiveInteger(flags["max-tokens"], "--max-tokens");
  const stallTimeoutMs = stallTimeoutFlag(flags["stall-timeout"]) * 1000;
  const settings: RequestSettings = {
    model: flags.model ?? DEFAULT_MODEL,
    maxTokens,
    effort: effortFlag(flags.effort ?? "max"),
    store: flags.store,
    stream: flags.stream,
    hasCanaries: bundle.canaries.length > 0,
  };

  log(describeBundle(bundle, passes.length * samples));

  // The API rejects a request when input plus max_tokens exceeds the window.
  if (bundle.estimatedTokens + maxTokens > CONTEXT_WINDOW_TOKENS) {
    throw new UsageError(
      `The bundle (about ${number(bundle.estimatedTokens)} tokens) plus --max-tokens (${number(maxTokens)}) exceeds the ${number(CONTEXT_WINDOW_TOKENS)}-token context window. Narrow the bundle with --include or --exclude, or lower --max-tokens.`,
    );
  }
  if (bundle.estimatedTokens * 1.3 + maxTokens > CONTEXT_WINDOW_TOKENS) {
    log("Warning: the token estimate is rough, and this bundle is close enough to the context window that the API may reject it.");
  }

  const outDir = outDirFor(flags);
  await writeBundle(outDir, bundle, packOptionsFor(flags));

  if (flags["dry-run"]) {
    const requestDir = path.join(outDir, "requests");
    await mkdir(requestDir, { recursive: true });
    const placeholder = `<contents of bundle.txt, ${number(bundle.text.length)} characters>`;
    for (const target of passes) {
      const request = buildRequest(placeholder, target, settings);
      await writeFile(path.join(requestDir, `${target.id}.json`), JSON.stringify(request, null, 2));
    }
    log(`Dry run: wrote ${passes.length} requests to ${requestDir}. Nothing was sent.`);
    return;
  }

  const apiKey = process.env.SUBQ_API_KEY;
  if (!apiKey) throw new UsageError("Set the SUBQ_API_KEY environment variable, or use --dry-run.");

  const showProgress = process.stderr.isTTY;
  const client: ClientOptions = {
    apiKey,
    baseUrl: flags["base-url"],
    maxAttempts: 3,
    retryDelayMs: 5000,
    stallTimeoutMs,
    onRetry: (attempt, reason) => log(`\nAttempt ${attempt} failed (${reason}). Retrying.`),
    ...(showProgress
      ? {
          onProgress: ({ reasoningChars, contentChars }) => {
            process.stderr.write(
              `\r  reasoning ${number(reasoningChars)} characters, answer ${number(contentChars)} characters`,
            );
          },
        }
      : {}),
  };

  const result = await runPasses(bundle, {
    outDir,
    passes,
    samples,
    settings,
    client,
    log: (message) => log(showProgress ? `\n${message}` : message),
  });

  await writeFile(path.join(outDir, "findings.json"), JSON.stringify(result, null, 2));
  await writeFile(path.join(outDir, "report.md"), renderReport(result));
  log(`\nWrote the report to ${path.join(outDir, "report.md")}.`);

  const failed = result.passes.flatMap((p) => p.samples).filter((s) => s.error !== null).length;
  if (failed > 0) {
    log(`${failed} requests failed. The report lists each failure.`);
    process.exitCode = 1;
  }
}

async function readJson<T>(file: string): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    throw new UsageError(`Could not read ${file}. Pass the output directory of a completed \`run\`.`);
  }
}

async function mutantsCommand(runDir: string, flags: Flags): Promise<void> {
  if (!flags.test) throw new UsageError("--test is required, for example --test \"npm test\".");
  const manifest = await readJson<Manifest>(path.join(runDir, "manifest.json"));
  const run = await readJson<RunResult>(path.join(runDir, "findings.json"));

  let mutants = run.passes.flatMap((p) => p.mutants);
  if (flags.limit) mutants = mutants.slice(0, positiveInteger(flags.limit, "--limit"));
  if (mutants.length === 0) throw new UsageError("This run has no mutants. Include the mutants pass in `run`.");

  log(`Checking ${mutants.length} mutants in ${manifest.root} with \`${flags.test}\`.`);
  log("Each mutant edits a file in place and restores it after the tests finish.");

  const outcomes = await verifyMutants(mutants, {
    root: manifest.root,
    allowedFiles: new Set(manifest.files),
    testCommand: flags.test,
    timeoutMs: positiveInteger(flags.timeout, "--timeout") * 1000,
    onOutcome: (index, outcome) => {
      const mutant = mutants[index];
      log(`${index + 1}/${mutants.length} ${outcome.status}: ${mutant?.file}:${mutant?.line}`);
    },
  });

  await writeFile(path.join(runDir, "mutants.json"), JSON.stringify({ mutants, outcomes }, null, 2));
  await writeFile(path.join(runDir, "mutants.md"), renderMutantReport(mutants, outcomes));
  log(`Wrote ${path.join(runDir, "mutants.md")}.`);
}

async function htmlCommand(runDir: string): Promise<void> {
  const run = await readJson<RunResult>(path.join(runDir, "findings.json"));
  const file = path.join(runDir, "report.html");
  await writeFile(file, renderHtmlReport(run));
  log(`Wrote ${file}.`);
}

/** Rebuilds a bundle from a run directory's bundle.txt, without its marker files. */
async function readBundle(runDir: string, root: string): Promise<Bundle> {
  let text: string;
  try {
    text = await readFile(path.join(runDir, "bundle.txt"), "utf8");
  } catch {
    throw new UsageError(`Could not read bundle.txt in ${runDir}. Pass the output directory of \`pack\` or \`run\`.`);
  }
  return { root, files: parseBundle(text), skipped: [], canaries: [], text, estimatedTokens: estimateTokens(text) };
}

const treeFlag = (flags: Flags): string => {
  if (!flags.tree) throw new UsageError("--tree is required: the directory that holds the bundle's files.");
  return path.resolve(flags.tree);
};

async function unpackCommand(runDir: string, flags: Flags): Promise<void> {
  const tree = treeFlag(flags);
  const existing = await readdir(tree).catch(() => []);
  if (existing.length > 0) throw new UsageError(`${tree} is not empty. Choose a new directory for --tree.`);
  const bundle = await readBundle(runDir, tree);
  const written = await unpackBundle(bundle.text, tree);
  log(`Wrote ${number(written.length)} files to ${tree}.`);
}

function agentEffortFlag(value: string): AgentEffort {
  const effort = AGENT_EFFORTS.find((level) => level === value);
  if (!effort) throw new UsageError(`--effort must be one of ${AGENT_EFFORTS.join(", ")} for agent, but got "${value}".`);
  return effort;
}

async function agentCommand(runDir: string, flags: Flags): Promise<void> {
  const tree = treeFlag(flags);
  if (!flags.model) throw new UsageError("--model is required for agent, for example --model claude-sonnet-5-5.");
  const bundle = await readBundle(runDir, tree);
  bundle.files = bundle.files.filter((file) => !file.path.startsWith(`${CANARY_DIR}/`));

  const differences = await treeDifferences(bundle.text, tree).catch(() => [`${tree} could not be read.`]);
  if (differences.length > 0) {
    throw new UsageError(
      `${tree} does not match the bundle (${differences.length} differences, the first: ${differences[0]}). Write it with \`unpack\`.`,
    );
  }

  const outDir = outDirFor(flags);
  await mkdir(outDir, { recursive: true });
  const manifest: Manifest = { root: tree, files: bundle.files.map((f) => f.path) };
  await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  const result = await runAgentPasses(bundle, {
    treeDir: tree,
    outDir,
    passes: selectPasses(flags, bundle),
    samples: positiveInteger(flags.samples, "--samples"),
    settings: {
      bin: flags["claude-bin"],
      model: flags.model,
      effort: agentEffortFlag(flags.effort ?? "high"),
      timeoutMs: positiveInteger(flags["sample-timeout"], "--sample-timeout") * 60_000,
    },
    log,
  });

  await writeFile(path.join(outDir, "findings.json"), JSON.stringify(result, null, 2));
  await writeFile(path.join(outDir, "report.md"), renderReport(result));
  log(`Wrote the report to ${path.join(outDir, "report.md")}.`);

  const failed = result.passes.flatMap((p) => p.samples).filter((s) => s.error !== null).length;
  if (failed > 0) {
    log(`${failed} samples failed. The report lists each failure.`);
    process.exitCode = 1;
  }
}

async function compareCommand(leftDir: string, rightDir: string, flags: Flags): Promise<void> {
  if (!flags.out) throw new UsageError("--out is required for compare.");
  const left = await readJson<RunResult>(path.join(leftDir, "findings.json"));
  const right = await readJson<RunResult>(path.join(rightDir, "findings.json"));
  const decisions = flags.matches ? readDecisions(await readJson<unknown>(path.resolve(flags.matches))) : [];

  const outDir = path.resolve(flags.out);
  await mkdir(outDir, { recursive: true });
  const title = (run: RunResult, ref: { pass: string; index: number }): string =>
    run.passes.find((p) => p.id === ref.pass)?.findings[ref.index]?.title ?? "";
  // candidates.json carries titles so a reviewer can read it. It is not for publishing.
  const pairs = candidates(left, right).map((c) => ({ ...c, leftTitle: title(left, c.left), rightTitle: title(right, c.right) }));
  await writeFile(path.join(outDir, "candidates.json"), JSON.stringify(pairs, null, 2));

  const comparison = compareRuns(left, right, decisions);
  await writeFile(path.join(outDir, "comparison.json"), JSON.stringify(comparison, null, 2));
  log(`Wrote ${pairs.length} candidate pairs and the comparison to ${outDir}.`);
  if (comparison.undecidedCandidates > 0) {
    log(`${comparison.undecidedCandidates} pairs have no decision yet, so the counts of findings only one side reported are too high.`);
  }
}

async function summarizeCommand(runDir: string): Promise<void> {
  const run = await readJson<RunResult>(path.join(runDir, "findings.json"));
  const optional = async <T>(file: string): Promise<T | undefined> => {
    try {
      return JSON.parse(await readFile(path.join(runDir, file), "utf8")) as T;
    } catch {
      return undefined;
    }
  };
  const skipped = await optional<{ reason: string }[]>("skipped.json");
  const mutants = await optional<{ outcomes: MutantOutcome[] }>("mutants.json");
  const summary = summarizeRun(run, {
    ...(skipped ? { skipped } : {}),
    ...(mutants ? { mutantOutcomes: mutants.outcomes } : {}),
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

async function main(): Promise<void> {
  const { values: flags, positionals } = parseFlags(process.argv.slice(2));
  const [command, target, second] = positionals;

  switch (command) {
    case "pack":
    case "run":
    case "mutants":
    case "html":
    case "unpack":
    case "agent":
    case "summarize":
      if (!target) throw new UsageError(`\`${command}\` needs a directory.`);
      if (command === "unpack") return unpackCommand(path.resolve(target), flags);
      if (command === "agent") return agentCommand(path.resolve(target), flags);
      if (command === "summarize") return summarizeCommand(path.resolve(target));
      if (command === "pack") return packCommand(target, flags);
      if (command === "run") return runCommandLine(target, flags);
      if (command === "html") return htmlCommand(path.resolve(target));
      return mutantsCommand(path.resolve(target), flags);
    case "compare":
      if (!target || !second) throw new UsageError("`compare` needs two run directories.");
      return compareCommand(path.resolve(target), path.resolve(second), flags);
    case "passes":
      for (const p of PASSES) process.stdout.write(`${p.id.padEnd(22)}${p.title}\n`);
      process.stdout.write(`${"change-impact".padEnd(22)}Impact of a proposed change (needs --change)\n`);
      process.stdout.write(`${CANARY_PASS.id.padEnd(22)}${CANARY_PASS.title} (needs --canaries)\n`);
      return;
    case undefined:
    case "help":
      process.stdout.write(USAGE);
      return;
    default:
      throw new UsageError(`Unknown command "${command}".`);
  }
}

main().catch((error: unknown) => {
  // parseArgs reports a bad flag as a TypeError with a `code` such as ERR_PARSE_ARGS_UNKNOWN_OPTION.
  const badFlag = error instanceof TypeError && "code" in error;
  const usage = error instanceof UsageError || badFlag;
  log(error instanceof Error ? `Error: ${error.message}` : String(error));
  if (usage) log("Run `node src/cli.ts help` for usage.");
  process.exitCode = usage ? 2 : 1;
});
