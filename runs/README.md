# Run summaries

These are the numbers from the runs described in
[A Whole Codebase in One Prompt](https://schalkneethling.com/posts/a-whole-codebase-in-one-prompt-with-subq-savant/).
Each `summary.json` was reduced from a run's `findings.json` and
`skipped.json`.

The summaries hold counts and token usage only. The findings, the quoted code,
the file lists, the model's reasoning text, and the bundle are left out,
because some findings describe security-related problems in the audited
project that are not fixed yet.

| Field | Meaning |
|---|---|
| `bundle` | Files packed, files skipped, and the token estimate made before the run. |
| `skippedByReason` | How many files were left out of the bundle, by reason. |
| `samples[].usage` | Token counts as the API reported them. |
| `samples[].error` | The harness's message when a sample failed. |
| `samples[].durationMs` | Wall-clock time for the sample. `null` in runs made before it was recorded. |
| `samples[].costUsd` | Cost at list prices. For an agent run this is an estimate, because a subscription does not bill per token. |
| `samples[].agent` | For an agent run: tokens per model, requests made, and Claude Code's own cost and duration figures. |
| `samples[].agent.outsidePaths` | Tool calls outside the agent's directory that returned an answer. Any such call fails the sample. |
| `samples[].agent.refusedOutsidePaths` | Tool calls outside the agent's directory that were refused, so the agent saw nothing. |
| `samples[].agent.ownOutputReads` | Reads of a file Claude Code wrote to hold an earlier, too-long tool answer of the same session. |
| `findings.byQuoteCheck` | `verified` means every quote was found in the cited file. |
| `findings.bySamplesAgreeing` | How many findings were reported by one sample, and by two. |
| `findings.byReviewVerdict` | Verdicts from the review of findings against the code, where one was done. |
| `markers.bySamplesRecalling` | How many marker files were returned by one sample, and by two. |

The directory ending in `-merged` combines the main run of November 21, 2026
with the passes that were rerun later, so its counts overlap with the other
directories.

## Baseline runs (December 2026)

The directories starting with `baseline-` hold a second experiment: the same
12 questions on one pinned commit of the audited project, answered three ways.

| Directory | Source |
|---|---|
| `baseline-savant` | SubQ Savant, one whole-codebase prompt per request, `max` effort. One pass, `contract-mismatches`, ran at `high` effort. |
| `baseline-agent-sonnet` | A read-only Claude Code agent on Claude Sonnet 5.5 at `high` effort. It could search and read the same files and nothing else. |
| `baseline-agent-haiku` | The same agent on Claude Haiku 5.5 at `high` effort. |
| `baseline-compare-savant-sonnet`, `baseline-compare-savant-haiku`, `baseline-compare-agents` | One `comparison.json` per pair of sources. |

Each source ran every pass twice. A reviewer on Claude Opus 5.5 then judged
every finding against the code without knowing which source reported it, and a
judge decided which findings from two sources describe the same defect.

`baseline-savant` joins three runs. Two requests of its main run were cut off
by the service and were sent again later, and `contract-mismatches` ran apart
from the others. The failed attempts' time is included in `durationMs`. Their
cost is not in `costUsd`, because the service reported no token usage for them.

The service was under heavy load while `baseline-savant` was made, so its
durations overstate how long Savant takes on a normal day. Four of its 26
samples took between 52 and 91 minutes and account for 276 of the 577 minutes
of request time; the other 22 took under 30 minutes each.

| Field | Meaning |
|---|---|
| `mutantOutcomes` | Each predicted code change was applied and the project's tests were run. `survived` means the tests still passed, so the prediction was right. `killed` means a test failed. |
| `passes[].left.matched` (and `right`) | Findings that the other source also reported in the same pass. |
| `passes[].left.matchedInAnotherPass` | Findings that the other source reported under a different pass. |
| `passes[].left.only` | Findings that the other source did not report. |
| `undecidedCandidates` | Candidate pairs with no judge decision. Zero in all three files. |

The agents' `costUsd` is an estimate at list prices, because a subscription
does not bill per token. It includes Claude Code's own system prompt and tool
definitions on every request.

A person then checked 20 of the 283 findings by hand: 4 that the reviewer
rated wrong, 6 rated partly right, and 10 rated confirmed.

| Hand check | Count |
|---|---|
| Firm verdicts given without seeing the reviewer's verdict | 16 of 20 |
| Of those, the same verdict as the reviewer | 5 |
| Different verdicts where, after reading the reviewer's reason, the person agreed with the reviewer | 11 of 11 |
