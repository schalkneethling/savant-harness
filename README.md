# savant-harness

Packs a whole codebase into one prompt, asks SubQ Savant a series of focused
questions about it, and checks every answer against the real files.

It exists to test one claim: that a model with a 4-million-token context window
can answer questions whose evidence is scattered across many files, which a
smaller model with search tools tends to miss.

## Requirements

Node 24 or later, which runs the TypeScript sources directly. The harness has
no runtime dependencies. `npm install` is needed for type-checking and for
loading the API key through Varlock.

## API key

The harness reads `SUBQ_API_KEY` from the environment. `.env.schema` tells
[Varlock](https://varlock.dev) to fetch it from 1Password
(`op://<your-vault>/SUBQ_API_KEY/SUBQ_API_KEY`, where you replace `<your-vault>`
with your own vault name) through the 1Password desktop app, so
the key never sits in a file or in shell history. This needs the `op` command
line tool with the desktop app integration turned on. Prefix any command that
sends a request with `npx varlock run --inject vars --`. The `--inject vars`
option passes only the variable itself, without Varlock's serialized copy of
every resolved value.

## Quick start

See what would be sent and what it would cost. This sends nothing:

```bash
node src/cli.ts pack ~/path/to/project
```

Write the exact requests to disk without sending them:

```bash
node src/cli.ts run ~/path/to/project --dry-run
```

Run every pass and write a report:

```bash
npx varlock run --inject vars -- node src/cli.ts run ~/path/to/project --canaries 5
```

Check the model's mutation predictions against the real test suite:

```bash
node src/cli.ts mutants savant-runs/<timestamp> --test "npm test"
```

Write a run's results as one HTML page, `report.html`, with filters by pass,
severity, and trust signal:

```bash
node src/cli.ts html savant-runs/<timestamp>
```

`node src/cli.ts help` lists every option.

## Comparing with an agent that searches the files

The baseline for the whole-codebase prompt is an agent that reads the same
files from disk with search tools. The agent is Claude Code in non-interactive
mode, limited to its `Read`, `Grep`, and `Glob` tools. It gets each pass's task
text unchanged and must answer in the same JSON shape, so the same quote check
and merge run on its answer.

Write the files of a run's bundle to a directory outside any repository, so
the agent sees exactly what the model saw and nothing else:

```bash
node src/cli.ts unpack savant-runs/<timestamp> --tree ~/agent-tree
```

Run the passes through the agent. This needs the `claude` command, signed in:

```bash
node src/cli.ts agent savant-runs/<timestamp> --tree ~/agent-tree --model claude-sonnet-5-5
```

Pair up the findings of the two runs. This writes `candidates.json`, the pairs
that cite the same file, for a reviewer to judge as the same defect or not.
Pass the decisions back with `--matches` to get the counts in
`comparison.json`:

```bash
node src/cli.ts compare savant-runs/<timestamp> savant-runs/<agent-timestamp> --out savant-runs/comparison
```

Print a run as counts, token usage, and durations only, which is what
[`runs/`](runs/README.md) holds:

```bash
node src/cli.ts summarize savant-runs/<timestamp>
```

Three things to know about the agent's numbers:

- **A sample fails when the agent saw anything outside its directory.** The
  harness reads every tool call in the session and fails the sample if a call
  that named a path outside the tree returned an answer, if the session had
  any other tool, or if it connected to a Model Context Protocol (MCP) server.
  A call outside the tree that Claude Code refused showed the agent nothing,
  so the harness counts it and keeps the sample. Claude Code saves a tool
  answer that is too long to a file of its own, and a read of that file also
  keeps the sample, because it holds only what a search of the tree returned.
- **Cost is an estimate at list prices.** A Claude subscription does not bill
  per token, so the harness multiplies the session's token counts by the
  prices in `src/agent-cost.ts`, which records the page and the date they were
  read from. It also keeps Claude Code's own estimate to cross-check.
- **Time is wall-clock per sample**, measured the same way for both kinds of
  run, from starting the request or the agent to reading its answer.

## How a run works

```
codebase ──pack──▶ bundle.txt ──┬─▶ pass 1, sample 1 ─┐
                                ├─▶ pass 1, sample 2 ─┤
                                ├─▶ pass 2, sample 1 ─┼─▶ check quotes ─▶ merge samples ─▶ report.md
                                └─▶ ...              ─┘
```

1. **Pack.** Every text file is wrapped in a header and each line gets its line
   number, so the model can cite `file:line`. Files ignored by git, generated
   output, binaries, files over 512 KB, and files likely to hold secrets
   (`.env*`, `*.pem`, `*.key`) are left out.
2. **Ask.** Each pass is one request. The system prompt and the bundle come
   first and never change, so later requests can reuse them from SubQ's prompt
   cache at a tenth of the input price. Only the task at the end differs.
3. **Sample.** Savant always samples at temperature 1, so two runs of the same
   pass differ. Each pass runs twice by default (`--samples`).
4. **Check.** The answer is JSON constrained by a schema. Every finding must
   quote the lines it cites, and the harness looks for each quote in the cited
   file. A quote that is not there marks the finding as likely invented.
5. **Merge.** Findings from different samples that point at the same place are
   counted as one, with the number of samples that agreed.

## Passes

| Id | Question |
|---|---|
| `odd-one-out` | Which conventions are followed in many places and broken in a few? |
| `broken-windows` | Which small lapses sit below the standard the surrounding code sets? |
| `state-machines` | What lifecycles does the code implement, and which transitions are wrong? |
| `invariants` | Which rules must always hold, and which writes can break them? |
| `untrusted-input` | Where does attacker-controlled input reach a dangerous operation? |
| `contract-mismatches` | Where do two sides of a boundary disagree? |
| `duplicated-knowledge` | Which rules are implemented more than once and have drifted apart? |
| `failure-paths` | Where is failure swallowed, half-handled, or unsafe to retry? |
| `tests-vs-behavior` | Which behaviors are untested, and which tests cannot fail? |
| `test-level` | Which tests are written at the wrong level? |
| `mutants` | Which code changes would no test catch? |
| `architecture` | Where does the real structure violate the intended one? |
| `change-impact` | What breaks if I make this change? Needs `--change "<description>"`. |
| `canary-recall` | Can the model return marker files placed through the prompt? Needs `--canaries <n>`. |

## Two built-in measurements

**Mutation predictions.** The `mutants` pass predicts changes that no test
would catch. The `mutants` command then applies each change, runs your test
command, and restores the file. "Survived" means the tests still passed, so the
prediction was right and the tests may have a gap. "Killed" means the tests
failed, so it was wrong. The result is a prediction accuracy you can compare
between models.

**Recall by position.** `--canaries 5` places five small marker files at even
intervals through the bundle, each holding a random value. The `canary-recall`
pass asks for all of them. A marker the model fails to return shows where in a
long prompt its recall drops.

## Output

Each run writes a directory under `savant-runs/`:

| File | Contents |
|---|---|
| `report.md` | The report: summary table, then every finding with its citations. |
| `findings.json` | The same results as data. |
| `bundle.txt` | Exactly what the model saw. |
| `manifest.json` | The codebase root and the files that were packed. |
| `skipped.json` | Files left out, with the reason for each. |
| `raw/<pass>-<n>.json` | Each response, including the model's reasoning text. |
| `mutants.md`, `mutants.json` | Written by the `mutants` command. |
| `report.html` | Written by the `html` command. |
| `raw/<pass>-<n>.jsonl` | For an agent run: every event of the session, tool calls included. |
| `candidates.json`, `comparison.json` | Written by the `compare` command to its `--out` directory. |

`manifest.json` also records the commit the files were read at and the options
they were packed with, when the codebase is a git repository.

## What is not verified

The tests run against a local mock server (`test/mock-server.ts`) that returns
the documented response shapes. The harness has also sent 33 real requests,
between 2026-11-21 and 2026-11-28, with prompts of 1.68 to 2.36 million input
tokens. They showed that streamed responses do carry `usage` and
`finish_reason`, and that the token estimate ran about 10% low for that
codebase. [`runs/`](runs/README.md) holds the counts and token usage from
those runs.

The request body follows SubQ's documentation field by field. Three things the
documentation does not state:

- **Streamed `usage` and `finish_reason`.** The docs describe the streamed
  `delta.reasoning` and `delta.content` fields and the `data: [DONE]`
  terminator, but not whether streamed chunks carry token usage. The harness
  reads usage when it is present and reports cost as "unknown" when it is not.
  `--no-stream` returns the fully documented response, at the risk of a timeout
  on a long request.
- **How the prompt cache decides what to reuse.** The docs give a cached-input
  price and a `cached_tokens` count, but not the rule or how long an entry
  lasts. The harness keeps the prompt prefix identical between requests, and
  the report's "Input from cache" column shows whether that worked. In the
  real runs it worked when requests followed each other closely, and one
  request sent 20 minutes after the previous one was billed as uncached.
- **Request size limit.** A 4-million-token bundle is roughly 16 MB of JSON.
  The docs give no maximum body size for inline text. The largest prompt
  sent so far was 2.36 million tokens.

Token counts before a run are estimates at four characters per token, because
SubQ documents no tokenizer.

## Stalled requests

A streamed request can run for an hour and still be healthy, so the harness
sets no limit on total time. It limits silence instead: when no data arrives
for 240 seconds (`--stall-timeout`), it drops the connection and retries, up to
three attempts in total. The limit cannot exceed 300 seconds, because Node's
built-in fetch ends a silent response at that point itself. A retry sends the
whole bundle again and is billed again.

The 300 seconds come from undici, the HTTP client behind Node's fetch. Its
[`bodyTimeout` option](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)
limits the time between two chunks of a response body and defaults to 300
seconds. A longer limit would need an undici `Agent` with a larger
`bodyTimeout`, passed to fetch as `dispatcher`. That means installing the
`undici` package, which would be the harness's first runtime dependency, so
the harness does not do it. This is from the undici and Node.js documentation
(read 2026-12-02) and has not been tested here.

`--no-stream` has no such limit of its own, because that kind of request is
silent until its one response arrives.

## Safety

- The bundle is sent to an external service. Requests set `store: false` unless
  you pass `--store`. Review `bundle.txt` from a `pack` or `--dry-run` first if
  the codebase is sensitive.
- The `mutants` command edits files in place, one at a time, and restores each
  one after the tests run, including on Ctrl-C. Run it on a clean working tree
  so `git status` can confirm nothing was left behind.
- A "killed" mutant can also mean the change was not valid code. The harness
  cannot tell those two cases apart.
- A "survived" mutant points at a possible gap in the tests, not a proven one.
  A change that alters no behavior, such as reordering two independent
  statements, also survives, and the harness does not check for that.
- A verified citation means the quoted lines exist. It does not mean the
  finding's reasoning is correct.

## Development

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

## License

[MIT](LICENSE)
