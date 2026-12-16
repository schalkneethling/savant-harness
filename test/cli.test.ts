/** Runs the command-line tool end to end against the mock server. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { Manifest, RunResult } from "../src/run.ts";
import { startMock } from "./mock-server.ts";
import { copyFixture, FIXTURE_TEST_COMMAND } from "./helpers.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const run = promisify(execFile);

const cli = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });

const ANSWERS = {
  findings: {
    findings: [
      {
        title: "The bulk discount boundary has no test",
        category: "untested-behavior",
        severity: "medium",
        explanation: "No test calls lineTotal with qty equal to the threshold.",
        evidence: [
          { file: "src/cart.js", line: 4, quote: "if (qty >= BULK_THRESHOLD) {", role: "code" },
          { file: "src/cart.test.js", line: 9, quote: 'test("discount well above the threshold", () => {', role: "test" },
        ],
        suggested_fix: "Add a test with qty 10.",
      },
      {
        title: "Invented finding",
        category: "untested-behavior",
        severity: "high",
        explanation: "This cites code that does not exist.",
        evidence: [{ file: "src/cart.js", line: 3, quote: "applyRegionalTax(price, region);", role: "code" }],
        suggested_fix: "None.",
      },
    ],
  },
  mutants: {
    mutants: [
      {
        file: "src/cart.js",
        line: 4,
        original: "if (qty >= BULK_THRESHOLD) {",
        mutant: "if (qty > BULK_THRESHOLD) {",
        why_survives: "No test uses qty 10.",
        nearest_test_file: "src/cart.test.js",
        nearest_test_line: 9,
        missing_assertion: "lineTotal(1, 10) equals 9",
        severity: "medium",
      },
    ],
  },
};

test("run writes a report, and mutants checks the predictions", async () => {
  const mock = await startMock({ answers: ANSWERS });
  const root = await copyFixture();
  const out = await mkdtemp(path.join(tmpdir(), "savant-out-"));
  try {
    await cli(
      ["run", root, "--passes", "tests-vs-behavior,mutants", "--samples", "2", "--out", out, "--base-url", mock.url],
      { SUBQ_API_KEY: "test-key" },
    );

    assert.equal(mock.requests.length, 4);
    const result = JSON.parse(await readFile(path.join(out, "findings.json"), "utf8")) as RunResult;
    const [tests, mutants] = result.passes;
    assert.deepEqual(
      tests?.findings.map((f) => [f.title, f.status, f.agreement]),
      [
        ["The bulk discount boundary has no test", "verified", 2],
        ["Invented finding", "unverified", 2],
      ],
    );
    assert.equal(mutants?.mutants.length, 1);
    assert.equal(mutants?.mutants[0]?.agreement, 2);
    assert.equal(result.source, "savant");
    assert.ok(result.passes.flatMap((p) => p.samples).every((s) => typeof s.durationMs === "number"));

    // The copied fixture is not a git repository, so there is no commit to record.
    const manifest = JSON.parse(await readFile(path.join(out, "manifest.json"), "utf8")) as Manifest;
    assert.equal(manifest.git, null);
    assert.deepEqual(manifest.packOptions, { include: [], exclude: [], maxFileBytes: 512 * 1024, canaries: 0 });

    const report = await readFile(path.join(out, "report.md"), "utf8");
    assert.match(report, /Citations verified\. Reported by 2 of 2 samples/);
    assert.match(report, /\*\*quote not in file\*\*/);
    assert.match(report, /\| Tests versus behavior \| 2 findings \| 1 \| 0 \| 2,000 in, 400 out \| 90% \| \$0\.0002 \|/);

    await cli(["mutants", out, "--test", FIXTURE_TEST_COMMAND]);
    const mutantReport = await readFile(path.join(out, "mutants.md"), "utf8");
    assert.match(mutantReport, /Prediction accuracy: 1 of 1 \(100%\)/);
  } finally {
    await mock.close();
  }
});

test("html writes a complete document and shows a review added to findings.json", async () => {
  const mock = await startMock({ answers: ANSWERS });
  const out = await mkdtemp(path.join(tmpdir(), "savant-out-"));
  try {
    await cli(
      ["run", await copyFixture(), "--passes", "tests-vs-behavior", "--samples", "1", "--out", out, "--base-url", mock.url],
      { SUBQ_API_KEY: "test-key" },
    );
    const findingsFile = path.join(out, "findings.json");
    const result = JSON.parse(await readFile(findingsFile, "utf8")) as RunResult;
    // A review is written by hand after the run, so its text must be escaped like model output.
    result.passes[0]!.findings[0]!.review = { verdict: "partly", summary: "The <b>risk</b> is overstated." };
    await writeFile(findingsFile, JSON.stringify(result));

    await cli(["html", out]);
    const page = await readFile(path.join(out, "report.html"), "utf8");
    assert.match(page, /^<!DOCTYPE html>/);
    assert.match(page, /<li class="pill review-partly">Review: partly right<\/li>/);
    assert.match(page, /The &lt;b&gt;risk&lt;\/b&gt; is overstated\./);
    assert.match(page, /1 of the 2 findings have had that check/);
  } finally {
    await mock.close();
  }
});

test("run --dry-run writes requests without the bundle text and sends nothing", async () => {
  const mock = await startMock({ answers: {} });
  const out = await mkdtemp(path.join(tmpdir(), "savant-out-"));
  try {
    await cli(["run", await copyFixture(), "--dry-run", "--out", out, "--base-url", mock.url, "--change", "Rename lineTotal"]);
    assert.equal(mock.requests.length, 0);
    const requests = await readdir(path.join(out, "requests"));
    assert.equal(requests.length, 13);
    assert.ok(requests.includes("change-impact.json"));
    const brokenWindows = JSON.parse(await readFile(path.join(out, "requests", "broken-windows.json"), "utf8"));
    const task: string = brokenWindows.messages[1].content[1].text;
    assert.match(task, /^Task: Broken windows\n/);
    // Each finding must cite both sides, so the quote check can verify the lapse and the standard.
    assert.match(task, /role "the lapse"/);
    assert.match(task, /role "the standard"/);
    const request = JSON.parse(await readFile(path.join(out, "requests", "mutants.json"), "utf8"));
    assert.match(request.messages[1].content[0].text, /^<contents of bundle\.txt/);
  } finally {
    await mock.close();
  }
});

test("run reports a response whose reasoning used all of max_tokens", async () => {
  const mock = await startMock({ answers: {}, reasoningOnly: true });
  const out = await mkdtemp(path.join(tmpdir(), "savant-out-"));
  try {
    await assert.rejects(
      cli(["run", await copyFixture(), "--passes", "invariants", "--samples", "1", "--out", out, "--base-url", mock.url], {
        SUBQ_API_KEY: "test-key",
      }),
      (error: { code?: number }) => error.code === 1,
    );
    const report = await readFile(path.join(out, "report.md"), "utf8");
    assert.match(report, /Sample 1 failed: Reasoning used all of max_tokens before the answer began/);
  } finally {
    await mock.close();
  }
});

test("a stall timeout longer than fetch's own limit is a usage error", async () => {
  await assert.rejects(
    cli(["run", await copyFixture(), "--stall-timeout", "301", "--dry-run"]),
    (error: { code?: number; stderr?: string }) =>
      error.code === 2 && /--stall-timeout must be at most 300/.test(error.stderr ?? ""),
  );
});

test("an unknown pass is a usage error", async () => {
  await assert.rejects(
    cli(["run", await copyFixture(), "--passes", "nope", "--dry-run"]),
    (error: { code?: number; stderr?: string }) => error.code === 2 && /Unknown pass "nope"/.test(error.stderr ?? ""),
  );
});
