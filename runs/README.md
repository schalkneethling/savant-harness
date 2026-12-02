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
| `findings.byQuoteCheck` | `verified` means every quote was found in the cited file. |
| `findings.bySamplesAgreeing` | How many findings were reported by one sample, and by two. |
| `findings.byReviewVerdict` | Verdicts from the review of findings against the code, where one was done. |
| `markers.bySamplesRecalling` | How many marker files were returned by one sample, and by two. |

The directory ending in `-merged` combines the main run of November 21, 2026
with the passes that were rerun later, so its counts overlap with the other
directories.
