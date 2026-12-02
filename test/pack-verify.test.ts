import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { CANARY_DIR, fileIndex, packCodebase, type PackOptions } from "../src/pack.ts";
import { checkFinding, checkQuote, mergeFindings } from "../src/verify.ts";
import type { Finding } from "../src/types.ts";
import { copyFixture, FIXTURE } from "./helpers.ts";

const DEFAULTS: PackOptions = { include: [], exclude: [], maxFileBytes: 512 * 1024, canaries: 0 };

test("pack numbers every line and wraps each file in a header", async () => {
  const bundle = await packCodebase(FIXTURE, DEFAULTS);
  assert.deepEqual(bundle.files.map((f) => f.path), ["package.json", "src/cart.js", "src/cart.test.js"]);
  assert.match(bundle.text, /<<<FILE path="src\/cart\.js" lines=8>>>\n1\|export const BULK_THRESHOLD = 10;/);
  assert.match(bundle.text, /\n4\|  if \(qty >= BULK_THRESHOLD\) \{\n/);
});

test("pack skips secrets and binary files, and honors include and exclude", async () => {
  const dir = await copyFixture();
  await writeFile(path.join(dir, ".env.local"), "TOKEN=secret");
  await writeFile(path.join(dir, "logo.bin"), Buffer.from([1, 0, 2]));

  const all = await packCodebase(dir, DEFAULTS);
  assert.ok(!all.text.includes("TOKEN=secret"));
  assert.deepEqual(
    all.skipped.map((s) => `${s.path}: ${s.reason}`).sort(),
    [".env.local: excluded by pattern", "logo.bin: binary"],
  );

  const narrowed = await packCodebase(dir, { ...DEFAULTS, include: ["src/**"], exclude: ["**/*.test.js"] });
  assert.deepEqual(narrowed.files.map((f) => f.path), ["src/cart.js"]);
});

test("canaries are spread from the start to the end of the bundle", async () => {
  const bundle = await packCodebase(FIXTURE, { ...DEFAULTS, canaries: 3 });
  assert.deepEqual(bundle.canaries.map((c) => c.depth), [0, 0.5, 1]);
  assert.equal(bundle.files[0]?.path, `${CANARY_DIR}/canary-1.txt`);
  assert.equal(bundle.files.at(-1)?.path, `${CANARY_DIR}/canary-3.txt`);
  for (const canary of bundle.canaries) {
    assert.ok(bundle.text.includes(`${canary.name} = ${canary.value}`));
  }
});

test("checkQuote reports where a quote really is", async () => {
  const files = fileIndex(await packCodebase(FIXTURE, DEFAULTS));
  const check = (file: string, line: number, quote: string) => checkQuote(files, file, line, quote);

  assert.deepEqual(check("src/cart.js", 4, "if (qty >= BULK_THRESHOLD) {"), { status: "exact", actualLine: 4 });
  // Leading "./" and changed indentation still match.
  assert.deepEqual(check("./src/cart.js", 5, "return   price * qty * 0.9;"), { status: "exact", actualLine: 5 });
  assert.deepEqual(check("src/cart.js", 1, "return price * qty;"), { status: "moved", actualLine: 7 });
  assert.deepEqual(check("src/cart.js", 4, "if (qty > BULK_THRESHOLD) {"), { status: "missing", actualLine: null });
  assert.deepEqual(check("src/cart.js", 6, "}"), { status: "weak", actualLine: null });
  assert.deepEqual(check("src/nope.js", 1, "export const x = 1;"), { status: "unknown-file", actualLine: null });
  // A quote spanning lines matches consecutive lines.
  assert.equal(check("src/cart.js", 4, "if (qty >= BULK_THRESHOLD) {\n    return price * qty * 0.9;").status, "exact");
});

test("mergeFindings counts samples that agree and puts verified findings first", async () => {
  const files = fileIndex(await packCodebase(FIXTURE, DEFAULTS));
  const finding = (title: string, line: number, quote: string): Finding => ({
    title,
    category: "test",
    severity: "medium",
    explanation: "",
    suggested_fix: "",
    evidence: [{ file: "src/cart.js", line, quote, role: "code" }],
  });
  const real = finding("Boundary is untested", 4, "if (qty >= BULK_THRESHOLD) {");
  const sameFromOtherSample = finding("No test at the threshold", 5, "if (qty >= BULK_THRESHOLD) {");
  const invented = finding("Invented", 2, "const taxRate = 0.2 * region;");

  const merged = mergeFindings([
    [invented, real].map((f) => checkFinding(files, f)),
    [sameFromOtherSample].map((f) => checkFinding(files, f)),
  ]);

  assert.deepEqual(
    merged.map((f) => [f.title, f.status, f.agreement]),
    [
      ["Boundary is untested", "verified", 2],
      ["Invented", "unverified", 1],
    ],
  );
});
