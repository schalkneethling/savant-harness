/**
 * Renders a run as one complete, self-contained HTML document, which opens
 * from disk and can be published as an artifact.
 *
 * Every string that came from the model is escaped, because model output is
 * data and must never be able to add markup or script to the page.
 */
import path from "node:path";
import { REVIEW_LABEL } from "./report.ts";
import { sampleCostUsd, type PassResult, type RunResult } from "./run.ts";
import type { Usage } from "./types.ts";
import type { CheckedEvidence, CheckedFinding, CheckedMutant, QuoteCheck } from "./verify.ts";

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Escapes prose and turns `backticked` spans into <code>. */
const prose = (text: string): string => escapeHtml(text).replace(/`([^`\n]+)`/g, "<code>$1</code>");

const number = (value: number): string => value.toLocaleString("en-US");
const dollars = (value: number): string => `$${value.toFixed(2)}`;

function citation(check: QuoteCheck): { label: string; ok: boolean } {
  switch (check.status) {
    case "exact":
      return { label: "quote found", ok: true };
    case "moved":
      return { label: `quote found at line ${check.actualLine}, not the cited line`, ok: true };
    case "missing":
      return { label: "quote not in file", ok: false };
    case "weak":
      return { label: "quote too short to check", ok: false };
    case "unknown-file":
      return { label: "file not in bundle", ok: false };
  }
}

const check = (c: QuoteCheck): string => {
  const { label, ok } = citation(c);
  return `<span class="check ${ok ? "is-ok" : "is-bad"}">${label}</span>`;
};

const STATUS_LABEL: Record<CheckedFinding["status"], string> = {
  verified: "All quotes found",
  partial: "Some quotes found",
  unverified: "No quote found",
};

const usagesOf = (pass: PassResult): Usage[] => pass.samples.flatMap((s) => (s.usage ? [s.usage] : []));

function evidenceItem(e: CheckedEvidence): string {
  return `<li>
        <p class="where"><span class="role">${prose(e.role)}</span> <code>${escapeHtml(e.file)}:${e.line}</code> ${check(e.check)}</p>
        <pre><code>${escapeHtml(e.quote)}</code></pre>
      </li>`;
}

function findingArticle(finding: CheckedFinding, pass: PassResult, samples: number, index: number): string {
  const searchable = [finding.title, finding.explanation, finding.category, ...finding.evidence.map((e) => e.file)]
    .join(" ")
    .toLowerCase();
  return `<article class="finding" id="${pass.id}-${index + 1}" data-severity="${finding.severity}" data-status="${finding.status}" data-agreed="${finding.agreement >= samples && samples > 1}" data-text="${escapeHtml(searchable)}">
    <h4>${prose(finding.title)}</h4>
    <ul class="tags">
      <li class="pill sev-${finding.severity}">${finding.severity} severity</li>
      <li class="pill status-${finding.status}">${STATUS_LABEL[finding.status]}</li>
      <li class="pill ${finding.agreement >= samples && samples > 1 ? "is-agreed" : ""}">${finding.agreement} of ${samples} samples</li>
      ${finding.review ? `<li class="pill review-${finding.review.verdict}">Review: ${REVIEW_LABEL[finding.review.verdict]}</li>` : ""}
      <li class="category">${escapeHtml(finding.category)}</li>
    </ul>
    <p>${prose(finding.explanation)}</p>
    ${finding.review ? `<p class="review review-${finding.review.verdict}"><strong>Checked against the code.</strong> ${prose(finding.review.summary)}</p>` : ""}
    <p class="fix"><strong>Suggested fix.</strong> ${prose(finding.suggested_fix)}</p>
    <details>
      <summary>${finding.evidence.length} citation${finding.evidence.length === 1 ? "" : "s"}</summary>
      <ol class="evidence">
      ${finding.evidence.map(evidenceItem).join("\n      ")}
      </ol>
    </details>
  </article>`;
}

function mutantRow(m: CheckedMutant, samples: number): string {
  return `<tr>
      <td><code>${escapeHtml(m.file)}:${m.line}</code><br>${check(m.check)}</td>
      <td><pre><code>${escapeHtml(m.original.trim())}</code></pre></td>
      <td><pre><code>${escapeHtml(m.mutant.trim())}</code></pre></td>
      <td>${prose(m.why_survives)}</td>
      <td>${prose(m.missing_assertion)}</td>
      <td class="num">${m.agreement} of ${samples}</td>
    </tr>`;
}

function passSection(pass: PassResult, samples: number): string {
  const parts: string[] = [];
  if (pass.note) parts.push(`<p class="note">${prose(pass.note)}</p>`);
  for (const sample of pass.samples) {
    if (sample.error !== null) {
      parts.push(`<p class="failed">Sample ${sample.index + 1} failed: ${escapeHtml(sample.error)}</p>`);
    }
  }

  if (pass.kind === "canaries" && pass.canaries.length > 0) {
    parts.push(`<p>Each marker file sits at a known depth in the prompt, where 0% is the start and 100% is the end. A marker the model fails to return shows where its recall drops.</p>
    <div class="track" aria-hidden="true">
      ${pass.canaries
        .map(
          (c) =>
            `<span class="marker ${c.recalledBy >= samples ? "is-full" : c.recalledBy > 0 ? "is-some" : "is-none"}" style="left:${(c.depth * 100).toFixed(1)}%"></span>`,
        )
        .join("")}
    </div>
    <div class="scroll"><table>
      <thead><tr><th scope="col">Marker</th><th scope="col" class="num">Depth in prompt</th><th scope="col" class="num">Returned by</th></tr></thead>
      <tbody>${pass.canaries
        .map(
          (c) =>
            `<tr><th scope="row">${escapeHtml(c.name)}</th><td class="num">${Math.round(c.depth * 100)}%</td><td class="num">${c.recalledBy} of ${samples} samples</td></tr>`,
        )
        .join("")}</tbody>
    </table></div>`);
  }

  for (const machine of pass.machines) {
    parts.push(`<section class="machine">
    <h4>${prose(machine.entity)}</h4>
    <p class="states">States: ${machine.states.map((s) => `<code>${escapeHtml(s)}</code>`).join(" ")}</p>
    <div class="scroll"><table>
      <thead><tr><th scope="col">From</th><th scope="col">To</th><th scope="col">Trigger</th><th scope="col">Where</th></tr></thead>
      <tbody>${machine.transitions
        .map(
          (t) =>
            `<tr><td><code>${escapeHtml(t.from)}</code></td><td><code>${escapeHtml(t.to)}</code></td><td>${prose(t.trigger)}</td><td><code>${escapeHtml(t.file)}:${t.line}</code><br>${check(t.check)}</td></tr>`,
        )
        .join("")}</tbody>
    </table></div>
  </section>`);
  }

  if (pass.mutants.length > 0) {
    parts.push(`<p>These are predictions. The harness's <code>mutants</code> command applies each one and runs the tests to see whether the prediction holds.</p>
    <div class="scroll"><table class="mutants">
      <thead><tr><th scope="col">Where</th><th scope="col">Original</th><th scope="col">Changed to</th><th scope="col">Why no test would fail</th><th scope="col">Missing assertion</th><th scope="col" class="num">Samples</th></tr></thead>
      <tbody>${pass.mutants.map((m) => mutantRow(m, samples)).join("")}</tbody>
    </table></div>`);
  }

  parts.push(...pass.findings.map((f, i) => findingArticle(f, pass, samples, i)));

  const empty =
    pass.findings.length + pass.mutants.length + pass.machines.length + pass.canaries.length === 0;
  if (empty) parts.push(`<p class="empty">Nothing was reported.</p>`);

  return `<section class="pass" id="${pass.id}" data-pass="${pass.id}">
  <h3>${escapeHtml(pass.title)} <span class="pass-id">${pass.id}</span></h3>
  ${parts.join("\n  ")}
  <p class="none-match" hidden>No finding in this pass matches the filters.</p>
</section>`;
}

function summaryRow(pass: PassResult, samples: number): string {
  const usages = usagesOf(pass);
  const prompt = usages.reduce((sum, u) => sum + u.prompt_tokens, 0);
  const cached = usages.reduce((sum, u) => sum + u.cached_tokens, 0);
  const cost = pass.samples.reduce((sum, s) => sum + (sampleCostUsd(s) ?? 0), 0);
  const failed = pass.samples.filter((s) => s.error !== null).length;
  const results =
    pass.kind === "mutants"
      ? `${pass.mutants.length} predicted`
      : pass.kind === "canaries"
        ? `${pass.canaries.filter((c) => c.recalledBy > 0).length} of ${pass.canaries.length} markers`
        : pass.kind === "state-machines"
          ? `${pass.machines.length} machines, ${pass.findings.length} findings`
          : `${pass.findings.length}`;
  const verified = pass.findings.filter((f) => f.status === "verified").length;
  const agreed = pass.findings.filter((f) => f.agreement >= samples && samples > 1).length;
  return `<tr>
      <th scope="row"><a href="#${pass.id}">${escapeHtml(pass.title)}</a></th>
      <td class="num">${results}</td>
      <td class="num">${pass.findings.length === 0 ? "" : verified}</td>
      <td class="num">${pass.findings.length === 0 ? "" : agreed}</td>
      <td class="num ${failed > 0 ? "is-bad" : ""}">${failed}</td>
      <td class="num">${prompt === 0 ? "unknown" : `${Math.round((cached / prompt) * 100)}%`}</td>
      <td class="num">${usages.length === 0 ? "unknown" : dollars(cost)}</td>
    </tr>`;
}

export function renderHtmlReport(run: RunResult): string {
  const samples = run.samplesPerPass;
  const project = path.basename(run.root);
  const findings = run.passes.flatMap((p) => p.findings);
  const usages = run.passes.flatMap(usagesOf);
  const totalCost = run.passes.flatMap((p) => p.samples).reduce((sum, s) => sum + (sampleCostUsd(s) ?? 0), 0);
  const prompt = usages.reduce((sum, u) => sum + u.prompt_tokens, 0);
  const cached = usages.reduce((sum, u) => sum + u.cached_tokens, 0);
  const output = usages.reduce((sum, u) => sum + u.completion_tokens, 0);
  const requests = run.passes.reduce((sum, p) => sum + p.samples.length, 0);
  const failed = run.passes.reduce((sum, p) => sum + p.samples.filter((s) => s.error !== null).length, 0);
  const count = (test: (f: CheckedFinding) => boolean): number => findings.filter(test).length;
  const agreed = count((f) => f.agreement >= samples && samples > 1);
  const date = run.createdAt.slice(0, 10);

  const reviewed = count((f) => f.review !== undefined);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(project)} audit</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Space+Grotesk:wght@500;600&display=swap">
<style>
/* Layout: one reading column. Summary and filters first, then one section per question asked of the model. */
:root {
  --bg: #f6f7fa; --surface: #ffffff; --fg: #1a1e29; --muted: #596273; --rule: #dde1e9;
  --accent: #a8125f; --code-bg: #eef0f5;
  --high: #b3261e; --medium: #8a5a00; --low: #47607a; --ok: #1c7248; --bad: #b3261e;
  --display: "Space Grotesk", "Inter", system-ui, sans-serif;
  --body: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #12151c; --surface: #1a1e28; --fg: #e7eaf1; --muted: #9ba4b4; --rule: #2c323f;
    --accent: #ff7fbb; --code-bg: #232835;
    --high: #ff8d84; --medium: #f0b95a; --low: #9db4cc; --ok: #6fd39c; --bad: #ff8d84;
    color-scheme: dark;
  }
}
:root[data-theme="dark"] {
  --bg: #12151c; --surface: #1a1e28; --fg: #e7eaf1; --muted: #9ba4b4; --rule: #2c323f;
  --accent: #ff7fbb; --code-bg: #232835;
  --high: #ff8d84; --medium: #f0b95a; --low: #9db4cc; --ok: #6fd39c; --bad: #ff8d84;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body {
  background: var(--bg); color: var(--fg); font: 16px/1.6 var(--body);
  padding-block: 2.5rem 4rem;
  padding-left: max(16px, env(safe-area-inset-left, 0px));
  padding-right: max(16px, env(safe-area-inset-right, 0px));
}
.page { max-width: 60rem; margin-inline: auto; display: grid; gap: 2.5rem; min-width: 0; }
.page > * { min-width: 0; }
.stack { display: grid; gap: 2.5rem; }
.stack > * { min-width: 0; }
h1, h2, h3, h4 { font-family: var(--display); line-height: 1.2; text-wrap: balance; margin: 0; }
h1 { font-size: 2.1rem; font-weight: 600; }
h2 { font-size: 1.45rem; font-weight: 600; }
h3 { font-size: 1.2rem; font-weight: 600; padding-top: 1.25rem; border-top: 2px solid var(--fg); }
h4 { font-size: 1.05rem; font-weight: 600; }
p { margin: 0; max-width: 68ch; }
a { color: var(--accent); }
a:focus-visible, summary:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code, pre { font-family: var(--mono); font-size: 0.85em; }
code { background: var(--code-bg); padding: 0.1em 0.3em; border-radius: 3px; overflow-wrap: anywhere; }
pre { margin: 0; background: var(--code-bg); padding: 0.6rem 0.75rem; border-radius: 4px; overflow-x: auto; white-space: pre; }
pre code { background: none; padding: 0; font-size: 1em; overflow-wrap: normal; }
.eyebrow { font-size: 0.8rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); font-weight: 600; }
.lede { color: var(--muted); }
header.masthead { display: grid; gap: 0.75rem; }
section { display: grid; gap: 1rem; min-width: 0; }
section > * { min-width: 0; }
.figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr)); gap: 1rem 1.5rem; margin: 0; padding: 1.25rem 0; border-block: 1px solid var(--rule); }
.figures div { display: grid; gap: 0.15rem; }
.figures dt { font-size: 0.8rem; color: var(--muted); order: 2; }
.figures dd { margin: 0; font: 600 1.6rem/1.1 var(--display); font-variant-numeric: tabular-nums; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; vertical-align: top; padding: 0.5rem 0.75rem 0.5rem 0; border-bottom: 1px solid var(--rule); }
thead th { font-size: 0.78rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); font-weight: 600; white-space: nowrap; }
tbody th { font-weight: 500; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.is-bad { color: var(--bad); font-weight: 600; }
table.mutants { min-width: 58rem; }
table.mutants pre { max-width: 16rem; }
.filters { display: flex; flex-wrap: wrap; gap: 0.75rem 1.25rem; align-items: end; background: var(--surface); border: 1px solid var(--rule); border-radius: 6px; padding: 1rem; }
.filters fieldset { border: 0; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 0.9rem; }
.filters legend, .filters .field > span { font-size: 0.78rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); font-weight: 600; padding: 0; margin-bottom: 0.25rem; display: block; }
.filters label { display: inline-flex; gap: 0.35rem; align-items: center; font-size: 0.9rem; }
.filters .field { display: grid; flex: 1 1 12rem; }
.filters input[type="search"], .filters select { font: inherit; font-size: 0.9rem; padding: 0.4rem 0.5rem; border: 1px solid var(--rule); border-radius: 4px; background: var(--bg); color: var(--fg); min-width: 0; width: 100%; }
.filters input[type="checkbox"] { accent-color: var(--accent); }
#shown { font-size: 0.9rem; color: var(--muted); flex-basis: 100%; }
.pass { gap: 1.25rem; scroll-margin-top: 1rem; }
.pass-id { font: 500 0.75rem var(--mono); color: var(--muted); margin-left: 0.4rem; white-space: nowrap; }
.finding { display: grid; gap: 0.6rem; padding-bottom: 1.25rem; border-bottom: 1px solid var(--rule); scroll-margin-top: 1rem; min-width: 0; }
.finding > * { min-width: 0; }
.tags { list-style: none; display: flex; flex-wrap: wrap; gap: 0.4rem; padding: 0; margin: 0; align-items: center; font-size: 0.78rem; }
.pill { border: 1px solid var(--rule); border-radius: 999px; padding: 0.1rem 0.6rem; color: var(--muted); white-space: nowrap; }
.sev-high { color: var(--high); border-color: var(--high); font-weight: 600; }
.sev-medium { color: var(--medium); border-color: var(--medium); }
.sev-low { color: var(--low); }
.status-verified, .is-agreed { color: var(--ok); border-color: var(--ok); }
.status-unverified { color: var(--bad); border-color: var(--bad); }
.pill.review-confirmed { color: var(--ok); border-color: var(--ok); }
.pill.review-partly { color: var(--medium); border-color: var(--medium); }
.pill.review-wrong { color: var(--bad); border-color: var(--bad); font-weight: 600; }
.review { border-left: 3px solid var(--rule); padding-left: 0.75rem; }
p.review-confirmed { border-left-color: var(--ok); }
p.review-partly { border-left-color: var(--medium); }
p.review-wrong { border-left-color: var(--bad); }
.category { font-family: var(--mono); color: var(--muted); }
.fix { color: var(--muted); }
.fix strong { color: var(--fg); font-weight: 600; }
summary { cursor: pointer; font-size: 0.9rem; color: var(--accent); width: fit-content; }
.evidence { display: grid; gap: 0.75rem; margin: 0.75rem 0 0; padding-left: 1.25rem; }
.evidence li { display: grid; gap: 0.35rem; min-width: 0; }
.where { font-size: 0.88rem; max-width: none; }
.role { font-weight: 600; }
.check { font-size: 0.78rem; white-space: nowrap; }
.check.is-ok { color: var(--ok); }
.check.is-bad { color: var(--bad); font-weight: 600; }
.note { border-left: 3px solid var(--accent); padding-left: 0.75rem; }
.failed { color: var(--bad); border-left: 3px solid var(--bad); padding-left: 0.75rem; }
.empty, .none-match { color: var(--muted); }
.states { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: baseline; font-size: 0.9rem; max-width: none; }
.machine { gap: 0.6rem; }
.track { position: relative; height: 1.5rem; margin-inline: 0.5rem; background: linear-gradient(var(--rule), var(--rule)) center / 100% 2px no-repeat; }
.marker { position: absolute; top: 50%; width: 0.9rem; height: 0.9rem; border-radius: 50%; transform: translate(-50%, -50%); border: 2px solid var(--ok); background: var(--ok); }
.marker.is-some { background: var(--bg); }
.marker.is-none { border-color: var(--bad); background: var(--bg); }
</style>
</head>
<body>

<div class="page">
<header class="masthead">
  <p class="eyebrow">Whole-codebase audit</p>
  <h1>${escapeHtml(project)}</h1>
  <p class="lede">On ${date}, <code>${escapeHtml(run.model)}</code> read all ${number(run.bundle.files)} files of this codebase in a single prompt, ${run.passes.length} times over. Each pass asked one kind of question, and each question was asked ${samples === 1 ? "once" : `${samples} times`}, at <code>${escapeHtml(run.effort)}</code> reasoning effort.</p>
</header>

<main class="stack">
<section aria-labelledby="summary-h">
  <h2 id="summary-h">Summary</h2>
  <dl class="figures">
    <div><dt>Findings</dt><dd>${number(findings.length)}</dd></div>
    <div><dt>High severity</dt><dd>${number(count((f) => f.severity === "high"))}</dd></div>
    <div><dt>Reported by every sample</dt><dd>${number(agreed)}</dd></div>
    <div><dt>With every quote found</dt><dd>${number(count((f) => f.status === "verified"))}</dd></div>
    <div><dt>Requests, ${failed} failed</dt><dd>${number(requests)}</dd></div>
    <div><dt>Total cost</dt><dd>${usages.length === 0 ? "unknown" : dollars(totalCost)}</dd></div>
  </dl>
  <p>Two signals say how far to trust a finding. A script looked for every quoted line in the real file, so <strong>all quotes found</strong> means the cited code exists where the model said it does. The model answers with randomness, so a finding <strong>reported by every sample</strong> came up independently more than once. Neither signal proves the reasoning is right, so each finding still needs a person to read the code.${reviewed === 0 ? "" : ` ${number(reviewed)} of the ${number(findings.length)} findings have had that check and carry a <strong>Review</strong> label with what it found.`}</p>
  <p class="lede">The model read ${number(prompt)} input tokens in total, ${prompt === 0 ? "0" : Math.round((cached / prompt) * 100)}% of them from the prompt cache, and wrote ${number(output)} output tokens.</p>
  <div class="scroll"><table>
    <thead><tr>
      <th scope="col">Pass</th><th scope="col" class="num">Results</th><th scope="col" class="num">All quotes found</th>
      <th scope="col" class="num">Every sample</th><th scope="col" class="num">Failed samples</th>
      <th scope="col" class="num">Input from cache</th><th scope="col" class="num">Cost</th>
    </tr></thead>
    <tbody>${run.passes.map((p) => summaryRow(p, samples)).join("")}</tbody>
  </table></div>
</section>

<section aria-labelledby="results-h">
  <h2 id="results-h">Results by pass</h2>
  <form class="filters" id="filters">
    <label class="field" for="q"><span>Search findings</span><input type="search" id="q" placeholder="Title, explanation, or file path"></label>
    <label class="field" for="pass"><span>Pass</span><select id="pass">
      <option value="">All passes</option>
      ${run.passes.map((p) => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join("")}
    </select></label>
    <fieldset><legend>Severity</legend>
      <label for="sev-high"><input type="checkbox" id="sev-high" value="high" checked> High</label>
      <label for="sev-medium"><input type="checkbox" id="sev-medium" value="medium" checked> Medium</label>
      <label for="sev-low"><input type="checkbox" id="sev-low" value="low" checked> Low</label>
    </fieldset>
    <fieldset><legend>Trust</legend>
      <label for="only-agreed"><input type="checkbox" id="only-agreed"> Every sample</label>
      <label for="only-verified"><input type="checkbox" id="only-verified"> All quotes found</label>
    </fieldset>
    <output id="shown" for="q pass sev-high sev-medium sev-low only-agreed only-verified">Showing all ${number(findings.length)} findings.</output>
  </form>
  ${run.passes.map((p) => passSection(p, samples)).join("\n")}
</section>
</main>
</div>

<script>
(() => {
  const form = document.getElementById("filters");
  const shown = document.getElementById("shown");
  const findings = [...document.querySelectorAll(".finding")];
  const sections = [...document.querySelectorAll(".pass")];
  const apply = () => {
    const query = form.q.value.trim().toLowerCase();
    const pass = form.pass.value;
    const severities = new Set(["high", "medium", "low"].filter((s) => document.getElementById("sev-" + s).checked));
    const agreedOnly = document.getElementById("only-agreed").checked;
    const verifiedOnly = document.getElementById("only-verified").checked;
    let visible = 0;
    for (const section of sections) {
      section.hidden = pass !== "" && section.dataset.pass !== pass;
      const own = findings.filter((f) => f.parentElement === section);
      let ownVisible = 0;
      for (const finding of own) {
        const match =
          severities.has(finding.dataset.severity) &&
          (!agreedOnly || finding.dataset.agreed === "true") &&
          (!verifiedOnly || finding.dataset.status === "verified") &&
          (query === "" || finding.dataset.text.includes(query));
        finding.hidden = !match;
        if (match) ownVisible += 1;
      }
      section.querySelector(".none-match").hidden = own.length === 0 || ownVisible > 0;
      if (!section.hidden) visible += ownVisible;
    }
    shown.textContent = "Showing " + visible + " of " + findings.length + " findings.";
  };
  form.addEventListener("input", apply);
  form.addEventListener("submit", (event) => event.preventDefault());
})();
</script>
</body>
</html>
`;
}
