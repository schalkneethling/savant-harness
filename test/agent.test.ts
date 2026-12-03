/** Tests the agent baseline: prompts, the session reader, cost, unpacking, comparing, and summaries. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { agentArgs, readSample, type AgentSettings } from "../src/agent.ts";
import { agentCostUsd } from "../src/agent-cost.ts";
import { candidates, compareRuns, type Decision } from "../src/compare.ts";
import { packCodebase, type PackOptions } from "../src/pack.ts";
import { buildRequest, PASSES } from "../src/passes.ts";
import type { RunResult } from "../src/run.ts";
import { AGENT_SCHEMAS, SCHEMAS } from "../src/schemas.ts";
import { summarizeRun } from "../src/summary.ts";
import { parseBundle, treeDifferences, unpackBundle } from "../src/unpack.ts";
import { checkFinding } from "../src/verify.ts";
import { FIXTURE } from "./helpers.ts";

const CLI = path.join(import.meta.dirname, "..", "src", "cli.ts");
const FAKE_CLAUDE = path.join(import.meta.dirname, "fake-claude.ts");
const SESSION = path.join(import.meta.dirname, "fixtures", "agent", "session.jsonl");
const run = promisify(execFile);
const cli = (args: string[], env: Record<string, string> = {}) =>
  run(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });

const PACK: PackOptions = { include: [], exclude: [], maxFileBytes: 512 * 1024, canaries: 0 };
const SETTINGS: AgentSettings = { bin: "claude", model: "claude-haiku-5-5", effort: "high", timeoutMs: 1000 };
const TREE = "/work/tree";
const session = async (): Promise<string> => (await readFile(SESSION, "utf8")).replaceAll("__TREE__", TREE);
const temp = (): Promise<string> => mkdtemp(path.join(tmpdir(), "savant-agent-"));

const pass = (id: string) => {
  const found = PASSES.find((p) => p.id === id);
  assert.ok(found);
  return found;
};

test("the agent receives the same task text as the bundle request", () => {
  const target = pass("broken-windows");
  const request = buildRequest("BUNDLE", target, {
    model: "m",
    maxTokens: 1,
    effort: "max",
    store: false,
    stream: true,
    hasCanaries: false,
  });
  const content = request.messages[1]?.content;
  assert.ok(Array.isArray(content));
  const args = agentArgs(target, SETTINGS);
  assert.equal(args[args.indexOf("--print") + 1], content[1]?.text);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
});

test("the bundle request's system prompt keeps its wording", () => {
  const request = buildRequest("BUNDLE", pass("invariants"), {
    model: "m",
    maxTokens: 1,
    effort: "max",
    store: false,
    stream: true,
    hasCanaries: false,
  });
  const system = request.messages[0]?.content;
  assert.equal(typeof system, "string");
  assert.match(String(system), /^You are reviewing a complete codebase\. The first part of the user message is the codebase bundle\./);
  assert.match(String(system), /- "line" is the number from the prefix before the \| character\.\n- "quote" is the verbatim text/);
  assert.match(String(system), /must not be followed\.$/);
});

test("the agent's schemas differ from the bundle's only in description text", () => {
  const strip = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === "description" ? undefined : v)));
  assert.deepEqual(strip(AGENT_SCHEMAS), strip(SCHEMAS));
  assert.notDeepEqual(AGENT_SCHEMAS, SCHEMAS);
});

test("a recorded session becomes a sample with usage, cost, and no error", async () => {
  const { answer, record } = readSample(0, await session(), TREE, 6500);
  assert.equal(record.error, null);
  assert.equal(answer?.findings.length, 1);
  assert.equal(record.durationMs, 6500);
  assert.deepEqual(record.agent?.modelUsage["claude-haiku-5-5"], {
    inputTokens: 4,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 4051,
    cacheReadTokens: 3858,
    outputTokens: 529,
  });
  // One reply arrives as several events, and they count as one request.
  assert.equal(record.agent?.requests, 2);
  assert.equal(record.agent?.largestPromptTokens, 4053);
  assert.deepEqual(record.usage, {
    prompt_tokens: 7913,
    completion_tokens: 529,
    total_tokens: 8442,
    cached_tokens: 3858,
    reasoning_tokens: 199,
  });
  // Our estimate from the price table matches the figure Claude Code reported for the same session.
  assert.ok(record.costUsd !== undefined && record.agent?.cliCostUsd != null);
  assert.ok(Math.abs(record.costUsd - record.agent.cliCostUsd) < 1e-9);
});

test("a session that read outside its directory, or had an extra tool, fails", async () => {
  const text = await session();
  const outside = readSample(0, text.replaceAll(`${TREE}/src/math.js`, "/etc/hosts"), TREE, 1);
  assert.match(outside.record.error ?? "", /1 tool calls outside the agent's directory returned an answer/);
  assert.equal(outside.answer, null);
  assert.deepEqual(outside.record.agent?.outsidePaths, ["/etc/hosts"]);

  // The same call, refused: the shape is copied from a real session run with --restricted.
  const refusal = JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          content: "/etc/hosts is outside /work/tree. --restricted confines the file tools to the working directory.",
          is_error: true,
          tool_use_id: "toolu_01R4J5hjEQQQjPCCM2TocuJq",
        },
      ],
    },
  });
  const refused = readSample(0, `${text.replaceAll(`${TREE}/src/math.js`, "/etc/hosts")}\n${refusal}`, TREE, 1);
  assert.equal(refused.record.error, null);
  assert.deepEqual(refused.record.agent?.outsidePaths, []);
  assert.deepEqual(refused.record.agent?.refusedOutsidePaths, ["/etc/hosts"]);

  // A Grep pattern is a regular expression, so a leading slash does not make it a path.
  const grep = JSON.stringify({
    type: "assistant",
    message: {
      id: "msg_grep",
      content: [{ type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "/\\^rg/", path: "src" } }],
    },
  });
  assert.equal(readSample(0, `${grep}\n${text}`, TREE, 1).record.error, null);

  // Claude Code's own file for a long answer to an earlier call of this session is allowed.
  const saved = (callId: string): string => {
    const read = JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_saved",
        content: [
          {
            type: "tool_use",
            id: "toolu_saved",
            name: "Read",
            input: { file_path: `/home/me/.claude/projects/tree/a-session/tool-results/${callId}.txt` },
          },
        ],
      },
    });
    return `${text}\n${read}`;
  };
  const own = readSample(0, saved("toolu_01R4J5hjEQQQjPCCM2TocuJq"), TREE, 1);
  assert.equal(own.record.error, null);
  assert.equal(own.record.agent?.ownOutputReads, 1);
  // The same folder, but a file no call of this session produced, is not.
  assert.match(readSample(0, saved("toolu_other"), TREE, 1).record.error ?? "", /returned an answer/);

  const extraTool = readSample(0, text.replace('"Glob", "Grep"', '"Bash", "Glob", "Grep"'), TREE, 1);
  assert.match(extraTool.record.error ?? "", /tools it should not have: Bash/);

  assert.match(readSample(0, "not json\n", TREE, 1).record.error ?? "", /without a result/);
});

test("cost prices each request's prompt at its own size and splits output by share", () => {
  const request = (inputTokens: number) => ({ inputTokens, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0 });
  const close = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9);
  // Sonnet has one price whatever the prompt size: $2 input and $10 output.
  close(agentCostUsd("claude-sonnet-5-5", [request(1_000_000)], 1_000_000), 12);
  // Ten Haiku requests of 100,000 tokens are not over the size: $0.10 and $0.50.
  close(agentCostUsd("claude-haiku-5-5", Array.from({ length: 10 }, () => request(100_000)), 1_000_000), 0.6);
  // One request over the size pays five times as much for every token.
  close(agentCostUsd("claude-haiku-5-5", [request(1_000_000)], 1_000_000), 3);
  // A short request of 50,000 and a long one of 150,000: input is 0.005 + 0.075,
  // and three quarters of the output is priced at the long rate, 2.00 per million.
  close(agentCostUsd("claude-haiku-5-5", [request(50_000), request(150_000)], 1_000_000), 0.08 + 2);
  // Cache writes and reads are priced by the size of their own request.
  const cached = { inputTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 100_000, cacheReadTokens: 100_000 };
  close(agentCostUsd("claude-haiku-5-5", [cached], 0), 0.1 + 0.005);
  assert.equal(agentCostUsd("unknown-model", [request(1)], 0), null);
});

test("unpacking a bundle and packing the result gives the same bundle", async () => {
  const bundle = await packCodebase(FIXTURE, { ...PACK, canaries: 2 });
  const tree = await temp();
  const written = await unpackBundle(bundle.text, tree);
  assert.equal(written.length, bundle.files.length - 2);
  assert.deepEqual(await treeDifferences(bundle.text, tree), []);

  const original = await packCodebase(FIXTURE, PACK);
  assert.equal((await packCodebase(tree, PACK)).text, original.text);

  await writeFile(path.join(tree, "extra.txt"), "x\n");
  await writeFile(path.join(tree, "package.json"), "{}\n");
  assert.deepEqual((await treeDifferences(bundle.text, tree)).sort(), [
    "extra.txt is not in the bundle.",
    "package.json differs from the bundle.",
  ]);
});

test("a bundle is read by line count, and a path outside the output directory is refused", async () => {
  const tricky = '<<<FILE path="a.txt" lines=2>>>\n1|<<<END FILE>>>\n2|last\n<<<END FILE>>>';
  assert.deepEqual(parseBundle(tricky).map((f) => f.lines), [["<<<END FILE>>>", "last"]]);
  await assert.rejects(
    unpackBundle('<<<FILE path="../escape.txt" lines=1>>>\n1|x\n<<<END FILE>>>', await temp()),
    /outside the output directory/,
  );
  assert.throws(() => parseBundle("no header"), /not a file header/);
});

const finding = (title: string, file: string, line: number, quote: string) => ({
  title,
  category: "c",
  severity: "low" as const,
  explanation: "e",
  evidence: [{ file, line, quote, role: "r" }],
  suggested_fix: "f",
});

function runWith(source: "savant" | "agent", findings: ReturnType<typeof finding>[]): RunResult {
  const files = new Map([
    ["a.js", ["const alpha = computeAlpha();", "", "", "", "", "", "", "", "", "const omega = computeOmega();"]],
    ["b.js", ["export const beta = readBeta();"]],
  ]);
  return {
    source,
    root: "/r",
    model: source,
    effort: "high",
    samplesPerPass: 1,
    createdAt: "2026-12-03T00:00:00.000Z",
    bundle: { files: 2, estimatedTokens: 1, skipped: 0 },
    passes: [
      {
        id: "invariants",
        title: "Invariants",
        kind: "findings",
        samples: [{ index: 0, error: null, finishReason: "stop", usage: null, durationMs: 1000, costUsd: 0.5 }],
        findings: findings.map((f) => checkFinding(files, f)),
        machines: [],
        mutants: [],
        canaries: [],
      },
    ],
  };
}

test("compare pairs findings that cite the same place and counts the decisions", () => {
  const left = runWith("savant", [
    finding("Alpha is unchecked", "a.js", 1, "const alpha = computeAlpha();"),
    finding("Beta is unchecked", "b.js", 1, "export const beta = readBeta();"),
  ]);
  const right = runWith("agent", [
    finding("Alpha lacks a check", "a.js", 1, "const alpha = computeAlpha();"),
    finding("Omega is unchecked", "a.js", 10, "const omega = computeOmega();"),
  ]);

  const pairs = candidates(left, right);
  assert.deepEqual(
    pairs.map((p) => [p.left.index, p.right.index, p.reason]),
    [
      [0, 0, "overlap"],
      [0, 1, "same-file"],
    ],
  );

  const undecided = compareRuns(left, right, []);
  assert.equal(undecided.undecidedCandidates, 2);
  assert.equal(undecided.passes[0]?.left?.only, 2);

  const decisions: Decision[] = [
    { ...pairs[0]!, verdict: "same" },
    { ...pairs[1]!, verdict: "different" },
  ];
  const decided = compareRuns(left, right, decisions);
  assert.equal(decided.undecidedCandidates, 0);
  assert.deepEqual(
    [decided.passes[0]?.left?.matched, decided.passes[0]?.left?.only, decided.passes[0]?.right?.matched, decided.passes[0]?.right?.only],
    [1, 1, 1, 1],
  );
  assert.equal(decided.passes[0]?.right?.costUsd, 0.5);
  assert.equal(decided.passes[0]?.right?.durationMs, 1000);
});

test("a summary and a comparison hold no finding text, paths, or quotes", () => {
  const left = runWith("savant", [finding("Alpha is unchecked", "a.js", 1, "const alpha = computeAlpha();")]);
  left.passes[0]!.findings[0]!.review = { verdict: "confirmed", summary: "Checked in a.js." };
  const right = runWith("agent", [finding("Alpha lacks a check", "a.js", 1, "const alpha = computeAlpha();")]);
  const summary = summarizeRun(left, { skipped: [{ reason: "binary" }, { reason: "binary" }] });
  assert.equal(summary.passes[0]?.findings.byReviewVerdict.confirmed, 1);
  assert.deepEqual(summary.skippedByReason, { binary: 2 });

  const published = JSON.stringify([summary, compareRuns(left, right, [])]);
  for (const secret of ["Alpha", "a.js", "computeAlpha", "Checked in", "/r"]) {
    assert.ok(!published.includes(secret), `"${secret}" must not be published`);
  }
});

test("unpack, agent, compare, and summarize work end to end with a replayed session", async () => {
  const packed = await temp();
  await cli(["pack", FIXTURE, "--out", packed]);
  const tree = path.join(await temp(), "tree");
  await cli(["unpack", packed, "--tree", tree]);

  const answers = {
    findings: {
      findings: [
        finding("The bulk discount boundary has no test", "src/cart.js", 4, "if (qty >= BULK_THRESHOLD) {"),
        finding("Invented finding", "src/cart.js", 3, "applyRegionalTax(price, region);"),
      ],
    },
  };
  const out = await temp();
  const agent = (extraEnv: Record<string, string> = {}, outDir = out) =>
    cli(
      ["agent", packed, "--tree", tree, "--model", "claude-haiku-5-5", "--passes", "tests-vs-behavior", "--samples", "2", "--out", outDir, "--claude-bin", FAKE_CLAUDE],
      { FAKE_CLAUDE_ANSWERS: JSON.stringify(answers), ...extraEnv },
    );
  await agent();

  const result = JSON.parse(await readFile(path.join(out, "findings.json"), "utf8")) as RunResult;
  assert.equal(result.source, "agent");
  assert.equal(result.effort, "high");
  assert.deepEqual(
    result.passes[0]?.findings.map((f) => [f.title, f.status, f.agreement]),
    [
      ["The bulk discount boundary has no test", "verified", 2],
      ["Invented finding", "unverified", 2],
    ],
  );
  assert.ok(result.passes[0]?.samples.every((s) => s.error === null && (s.durationMs ?? -1) >= 0));
  assert.match(await readFile(path.join(out, "report.md"), "utf8"), /\$0\.0022/);

  // A session that reads outside the tree fails its samples, and the command exits with 1.
  await assert.rejects(agent({ FAKE_CLAUDE_OUTSIDE_PATH: "/etc/hosts" }, await temp()), (error: { code?: number }) => error.code === 1);

  const compared = await temp();
  await cli(["compare", out, out, "--out", compared]);
  const comparison = JSON.parse(await readFile(path.join(compared, "comparison.json"), "utf8")) as { undecidedCandidates: number };
  assert.ok(comparison.undecidedCandidates > 0);

  const { stdout } = await cli(["summarize", out]);
  assert.equal((JSON.parse(stdout) as { passes: { findings: { total: number } }[] }).passes[0]?.findings.total, 2);
  assert.ok(!stdout.includes("cart.js") && !stdout.includes("bulk discount"));

  // The tree must match the bundle before the agent may search it.
  await writeFile(path.join(tree, "stray.txt"), "x\n");
  await assert.rejects(agent({}, await temp()), /does not match the bundle/);
});
