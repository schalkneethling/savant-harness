/**
 * Tests the model's mutation predictions by running the real test suite.
 *
 * For each predicted mutant: apply the change, run the tests, restore the
 * file. If the tests still pass the mutant "survived": no test caught the
 * change, so the prediction was right and the tests may have a gap. It is not a
 * proven gap, because a change that alters no behavior survives too, and
 * nothing here checks for that. If the tests fail the mutant was "killed":
 * either the prediction was wrong, or the change broke the code outright.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizePath } from "./verify.ts";

export interface MutantInput {
  file: string;
  line: number;
  original: string;
  mutant: string;
}

export type MutantStatus =
  /** Tests passed with the change applied: the prediction was right, and the tests may have a gap. */
  | "survived"
  /** Tests failed with the change applied: the prediction was wrong, or the change broke the code. */
  | "killed"
  /** Tests ran longer than the limit, which usually means the change caused a hang. */
  | "timeout"
  /** The change could not be applied, so no tests ran. */
  | "not-applied";

export interface MutantOutcome {
  status: MutantStatus;
  detail: string;
  durationMs: number;
}

const lineOfOffset = (source: string, offset: number): number =>
  source.slice(0, offset).split("\n").length;

/**
 * Returns `source` with the mutant applied, or `null` when `original` cannot be located.
 *
 * Surrounding whitespace is trimmed from both texts before matching, so the
 * file keeps its own indentation when the model got the indentation wrong.
 * When `original` occurs more than once, the occurrence nearest the cited
 * line is replaced.
 */
export function applyMutant(source: string, mutant: MutantInput): string | null {
  const original = mutant.original.trim();
  const replacement = mutant.mutant.trim();
  if (original.length === 0 || original === replacement) return null;

  let best: { at: number; distance: number } | null = null;
  for (let at = source.indexOf(original); at !== -1; at = source.indexOf(original, at + 1)) {
    const distance = Math.abs(lineOfOffset(source, at) - mutant.line);
    if (best === null || distance < best.distance) best = { at, distance };
  }
  if (best === null) return null;
  return source.slice(0, best.at) + replacement + source.slice(best.at + original.length);
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

/** Runs a shell command and kills its whole process group when it exceeds the limit. */
export function runCommand(command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    // `detached` gives the command its own process group, so the timeout can
    // also stop grandchildren such as test workers.
    const child = spawn(command, { shell: true, cwd, detached: true, stdio: "ignore" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, timedOut, durationMs: Date.now() - started });
    });
  });
}

export interface VerifyMutantsOptions {
  root: string;
  /** Files the bundle contained. Mutants naming any other file are refused. */
  allowedFiles: Set<string>;
  testCommand: string;
  timeoutMs: number;
  onOutcome?: (index: number, outcome: MutantOutcome) => void;
}

/**
 * Applies each mutant in turn and runs the test command.
 *
 * The file path comes from model output, so it is only used when the bundle
 * contained that file and it resolves inside `root`. The test command comes
 * from the user and is never taken from model output.
 */
export async function verifyMutants(
  mutants: MutantInput[],
  options: VerifyMutantsOptions,
): Promise<MutantOutcome[]> {
  const root = path.resolve(options.root);

  const baseline = await runCommand(options.testCommand, root, options.timeoutMs);
  if (baseline.timedOut || baseline.exitCode !== 0) {
    throw new Error(
      `The test command must pass before any mutant is applied, but it ${
        baseline.timedOut ? "timed out" : `exited with code ${baseline.exitCode}`
      }.`,
    );
  }

  // Set while a mutated file is on disk, so an interrupt can put it back.
  let restore: (() => void) | null = null;
  const onSignal = (): void => {
    restore?.();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const outcomes: MutantOutcome[] = [];
  try {
    for (const [index, mutant] of mutants.entries()) {
      const outcome = await verifyOne(mutant, root, options, (fn) => (restore = fn));
      outcomes.push(outcome);
      options.onOutcome?.(index, outcome);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return outcomes;
}

async function verifyOne(
  mutant: MutantInput,
  root: string,
  options: VerifyMutantsOptions,
  setRestore: (fn: (() => void) | null) => void,
): Promise<MutantOutcome> {
  const notApplied = (detail: string): MutantOutcome => ({ status: "not-applied", detail, durationMs: 0 });

  const relative = normalizePath(mutant.file);
  const absolute = path.resolve(root, relative);
  if (!options.allowedFiles.has(relative) || !absolute.startsWith(root + path.sep)) {
    return notApplied("The file was not part of the analyzed bundle.");
  }

  let source: string;
  try {
    source = readFileSync(absolute, "utf8");
  } catch {
    return notApplied("The file could not be read.");
  }
  const mutated = applyMutant(source, mutant);
  if (mutated === null) return notApplied("The original text was not found in the file.");

  const putBack = (): void => writeFileSync(absolute, source);
  setRestore(putBack);
  writeFileSync(absolute, mutated);
  try {
    const result = await runCommand(options.testCommand, root, options.timeoutMs);
    if (result.timedOut) {
      return { status: "timeout", detail: "The test command exceeded the time limit.", durationMs: result.durationMs };
    }
    return result.exitCode === 0
      ? { status: "survived", detail: "Tests passed with the change applied.", durationMs: result.durationMs }
      : { status: "killed", detail: `Tests exited with code ${result.exitCode}.`, durationMs: result.durationMs };
  } finally {
    putBack();
    setRestore(null);
  }
}
