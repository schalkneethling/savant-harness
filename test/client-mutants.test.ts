import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { complete, costUsd, StalledStreamError, SubqApiError, type ClientOptions } from "../src/client.ts";
import { applyMutant, verifyMutants } from "../src/mutants.ts";
import { buildRequest, PASSES, type RequestSettings } from "../src/passes.ts";
import { startMock } from "./mock-server.ts";
import { copyFixture, FIXTURE_TEST_COMMAND } from "./helpers.ts";

const SETTINGS: RequestSettings = {
  model: "subq-savant-1.4",
  maxTokens: 1000,
  effort: "max",
  store: false,
  stream: true,
  hasCanaries: false,
};
const firstPass = PASSES[0]!;
const clientFor = (url: string): ClientOptions => ({
  apiKey: "test-key",
  baseUrl: url,
  maxAttempts: 3,
  retryDelayMs: 0,
  stallTimeoutMs: 5000,
});

test("a streamed response is assembled from reasoning and content deltas", async () => {
  const mock = await startMock({ answers: { findings: { findings: [] } } });
  try {
    const result = await complete(buildRequest("BUNDLE", firstPass, SETTINGS), clientFor(mock.url));
    assert.equal(result.content, '{"findings":[]}');
    assert.equal(result.reasoning, "thinking");
    assert.equal(result.finishReason, "stop");
    assert.deepEqual(result.usage, {
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      cached_tokens: 900,
      reasoning_tokens: 150,
    });
    // 100 uncached input, 900 cached input, 200 output tokens.
    assert.equal(costUsd(result.usage!).toFixed(6), ((100 * 0.1 + 900 * 0.01 + 200 * 0.5) / 1e6).toFixed(6));
  } finally {
    await mock.close();
  }
});

test("the request puts the bundle before the task and nests the schema as documented", async () => {
  const mock = await startMock({ answers: {} });
  try {
    await complete(buildRequest("BUNDLE", firstPass, SETTINGS), clientFor(mock.url));
    const body = mock.requests[0]!;
    assert.equal(mock.headers[0]?.authorization, "Bearer test-key");
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[1].content[0].text, "BUNDLE");
    assert.match(body.messages[1].content[1].text, /^Task: /);
    assert.equal(body.response_format.type, "json_schema");
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal(body.response_format.json_schema.schema.additionalProperties, false);
    assert.equal(body.reasoning_effort, "max");
    assert.equal(body.store, false);
    assert.equal("temperature" in body, false);
  } finally {
    await mock.close();
  }
});

test("usage is null when the stream carries none", async () => {
  const mock = await startMock({ answers: {}, includeUsage: false });
  try {
    const result = await complete(buildRequest("BUNDLE", firstPass, SETTINGS), clientFor(mock.url));
    assert.equal(result.usage, null);
  } finally {
    await mock.close();
  }
});

test("a stream that ends before [DONE] is retried", async () => {
  const mock = await startMock({ answers: {}, truncateFirst: 1 });
  try {
    const retries: number[] = [];
    const result = await complete(buildRequest("BUNDLE", firstPass, SETTINGS), {
      ...clientFor(mock.url),
      onRetry: (attempt) => retries.push(attempt),
    });
    assert.equal(result.content, "{}");
    assert.deepEqual(retries, [1]);
    assert.equal(mock.requests.length, 2);
  } finally {
    await mock.close();
  }
});

test("a stream that goes silent is abandoned and retried", async () => {
  const mock = await startMock({ answers: {}, stallFirst: 1 });
  try {
    const retries: string[] = [];
    const result = await complete(buildRequest("BUNDLE", firstPass, SETTINGS), {
      ...clientFor(mock.url),
      stallTimeoutMs: 100,
      onRetry: (_attempt, reason) => retries.push(reason),
    });
    assert.equal(result.content, "{}");
    assert.deepEqual(retries, ["No data arrived for 0 seconds."]);
    assert.equal(mock.requests.length, 2);
  } finally {
    await mock.close();
  }
});

test("a stream that goes silent on every attempt fails with a stall error", async () => {
  const mock = await startMock({ answers: {}, stallFirst: 2 });
  try {
    await assert.rejects(
      complete(buildRequest("BUNDLE", firstPass, SETTINGS), { ...clientFor(mock.url), maxAttempts: 2, stallTimeoutMs: 100 }),
      StalledStreamError,
    );
    assert.equal(mock.requests.length, 2);
  } finally {
    await mock.close();
  }
});

test("a 400 is reported with its code and is not retried", async () => {
  const mock = await startMock({
    answers: {},
    fail: { status: 400, code: "context_length_exceeded", message: "Too long." },
  });
  try {
    await assert.rejects(
      complete(buildRequest("BUNDLE", firstPass, SETTINGS), clientFor(mock.url)),
      (error: unknown) => error instanceof SubqApiError && error.code === "context_length_exceeded" && error.status === 400,
    );
    assert.equal(mock.requests.length, 1);
  } finally {
    await mock.close();
  }
});

test("a non-streaming response is read from choices[0].message", async () => {
  const mock = await startMock({ answers: {}, reasoningOnly: true });
  try {
    const request = buildRequest("BUNDLE", firstPass, { ...SETTINGS, stream: false });
    const result = await complete(request, clientFor(mock.url));
    assert.equal(result.content, null);
    assert.equal(result.finishReason, "length");
    assert.equal(result.usage?.reasoning_tokens, 150);
  } finally {
    await mock.close();
  }
});

test("applyMutant replaces the occurrence nearest the cited line", () => {
  const source = "a = 1;\nb = a + 1;\nc = a + 1;\n";
  assert.equal(applyMutant(source, { file: "f", line: 3, original: "a + 1", mutant: "a - 1" }), "a = 1;\nb = a + 1;\nc = a - 1;\n");
  // The file keeps its own indentation when the model's indentation differs.
  assert.equal(
    applyMutant("if (x) {\n    return 1;\n}\n", { file: "f", line: 2, original: "  return 1;", mutant: "return 2;" }),
    "if (x) {\n    return 2;\n}\n",
  );
  assert.equal(applyMutant(source, { file: "f", line: 1, original: "zzz", mutant: "y" }), null);
  assert.equal(applyMutant(source, { file: "f", line: 1, original: "a = 1;", mutant: "a = 1;" }), null);
});

test("verifyMutants runs the tests for each mutant and restores every file", async () => {
  const root = await copyFixture();
  const cartPath = path.join(root, "src", "cart.js");
  const before = await readFile(cartPath, "utf8");

  const outcomes = await verifyMutants(
    [
      // No test uses qty === 10, so the tests still pass.
      { file: "src/cart.js", line: 4, original: "if (qty >= BULK_THRESHOLD) {", mutant: "if (qty > BULK_THRESHOLD) {" },
      // The "well above the threshold" test expects 90.
      { file: "src/cart.js", line: 5, original: "price * qty * 0.9", mutant: "price * qty * 0.8" },
      { file: "src/cart.js", line: 1, original: "no such text here", mutant: "x" },
      { file: "../outside.js", line: 1, original: "a", mutant: "b" },
    ],
    {
      root,
      allowedFiles: new Set(["src/cart.js", "src/cart.test.js"]),
      testCommand: FIXTURE_TEST_COMMAND,
      timeoutMs: 60_000,
    },
  );

  assert.deepEqual(outcomes.map((o) => o.status), ["survived", "killed", "not-applied", "not-applied"]);
  assert.equal(await readFile(cartPath, "utf8"), before);
});

test("verifyMutants refuses to start when the tests already fail", async () => {
  const root = await copyFixture();
  await assert.rejects(
    verifyMutants([], { root, allowedFiles: new Set(), testCommand: "exit 3", timeoutMs: 60_000 }),
    /must pass before any mutant is applied/,
  );
});
