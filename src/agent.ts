/**
 * Runs the same passes through an agent that searches the files on disk.
 *
 * The agent is Claude Code in non-interactive mode, limited to the Read, Grep,
 * and Glob tools. It receives each pass's task text unchanged and must answer
 * in the same JSON shape, so the same quote check and merge run on its answer.
 *
 * Flags follow `claude --help` (version 2.1.333). The shape of the output
 * events was captured from a real session, and a reduced copy of that capture
 * is the test fixture in test/fixtures/agent/.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { agentCostUsd, promptTokens, type RequestUsage } from "./agent-cost.ts";
import type { Bundle } from "./pack.ts";
import { agentSystemPrompt, taskText, type Pass } from "./passes.ts";
import { combine, type PassResult, type RunResult, type SampleRecord } from "./run.ts";
import { AGENT_SCHEMAS, parseAnswer, type ParsedAnswer } from "./schemas.ts";
import type { AgentSampleStats, AgentUsage, Usage } from "./types.ts";

/** The only tools the agent may call. */
export const AGENT_TOOLS = ["Read", "Grep", "Glob"] as const;
/** Claude Code adds this tool itself to receive the schema-constrained answer. */
const ANSWER_TOOL = "StructuredOutput";

export const AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgentEffort = (typeof AGENT_EFFORTS)[number];

export interface AgentSettings {
  /** The `claude` executable. Tests pass a script that replays a recorded session. */
  bin: string;
  model: string;
  effort: AgentEffort;
  /** A sample that runs longer than this is stopped and recorded as failed. */
  timeoutMs: number;
}

/** The command-line arguments for one sample. */
export function agentArgs(target: Pass, settings: AgentSettings): string[] {
  return [
    "--print",
    taskText(target),
    "--model",
    settings.model,
    "--effort",
    settings.effort,
    // Removes the tools that run commands and confines file tools to the working directory.
    "--restricted",
    // Loads no CLAUDE.md, memory, skills, hooks, or plugins from the user's own setup.
    "--safe-mode",
    "--strict-mcp-config",
    "--tools",
    AGENT_TOOLS.join(","),
    // Nobody is there to answer a permission prompt, so anything that would ask is refused.
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
    "--system-prompt",
    agentSystemPrompt(),
    "--json-schema",
    JSON.stringify(AGENT_SCHEMAS[target.kind].schema),
  ];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const numOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** What the harness reads out of one session's event stream. */
export interface AgentTranscript {
  /** The directory the session ran in, as Claude Code reported it. */
  cwd: string | null;
  tools: string[];
  mcpServers: string[];
  /** Every path a tool call named, with the id of the call. */
  toolPaths: { callId: string; path: string }[];
  /** Ids of every tool call the session made. */
  callIds: string[];
  /** Ids of the tool calls that returned an error and so no content. */
  failedCalls: string[];
  /** The prompt of each request to the model, by how each part is billed. */
  requests: (RequestUsage & { model: string })[];
  apiRetries: number;
  rateLimitWarnings: number;
  /** The final event, or `null` when the session ended without one. */
  result: Record<string, unknown> | null;
}

/**
 * Tool inputs that hold a path. A Glob pattern counts when it is absolute. A
 * Grep pattern never counts, because it is a regular expression and may start
 * with a slash.
 */
function pathsIn(tool: string, input: unknown): string[] {
  if (!isRecord(input)) return [];
  const paths = [input.file_path, input.path].filter((v): v is string => typeof v === "string");
  if (tool === "Glob" && typeof input.pattern === "string" && path.isAbsolute(input.pattern)) paths.push(input.pattern);
  return paths;
}

/** Reads a session's events, one JSON object per line. Lines that are not JSON are skipped. */
export function readTranscript(output: string): AgentTranscript {
  const transcript: AgentTranscript = {
    cwd: null,
    tools: [],
    mcpServers: [],
    toolPaths: [],
    callIds: [],
    failedCalls: [],
    requests: [],
    apiRetries: 0,
    rateLimitWarnings: 0,
    result: null,
  };
  // One reply from the model arrives as several events with the same message id.
  const seenMessages = new Set<string>();
  const seenToolCalls = new Set<string>();

  for (const line of output.split("\n")) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;

    if (event.type === "system" && event.subtype === "init") {
      transcript.cwd = typeof event.cwd === "string" ? event.cwd : null;
      transcript.tools = strings(event.tools);
      transcript.mcpServers = Array.isArray(event.mcp_servers)
        ? event.mcp_servers.map((s) => (isRecord(s) && typeof s.name === "string" ? s.name : "unnamed"))
        : [];
    } else if (event.type === "system" && event.subtype === "api_retry") {
      transcript.apiRetries++;
    } else if (event.type === "rate_limit_event") {
      const info = isRecord(event.rate_limit_info) ? event.rate_limit_info : {};
      if (info.status !== "allowed") transcript.rateLimitWarnings++;
    } else if (event.type === "assistant" && isRecord(event.message)) {
      const message = event.message;
      const id = typeof message.id === "string" ? message.id : "";
      if (!seenMessages.has(id) && isRecord(message.usage)) {
        seenMessages.add(id);
        const usage = message.usage;
        const writes = isRecord(usage.cache_creation) ? usage.cache_creation : {};
        const write1h = num(writes.ephemeral_1h_input_tokens);
        transcript.requests.push({
          model: typeof message.model === "string" ? message.model : "",
          inputTokens: num(usage.input_tokens),
          // A write with no stated lifetime is counted at the five-minute rate.
          cacheWrite5mTokens: num(usage.cache_creation_input_tokens) - write1h,
          cacheWrite1hTokens: write1h,
          cacheReadTokens: num(usage.cache_read_input_tokens),
        });
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        const callId = typeof block.id === "string" ? block.id : "";
        if (seenToolCalls.has(callId)) continue;
        seenToolCalls.add(callId);
        transcript.callIds.push(callId);
        const tool = typeof block.name === "string" ? block.name : "";
        for (const named of pathsIn(tool, block.input)) transcript.toolPaths.push({ callId, path: named });
      }
    } else if (event.type === "user" && isRecord(event.message)) {
      // A tool's answer comes back as a user event that names the call it answers.
      for (const block of Array.isArray(event.message.content) ? event.message.content : []) {
        if (!isRecord(block) || block.type !== "tool_result" || block.is_error !== true) continue;
        if (typeof block.tool_use_id === "string") transcript.failedCalls.push(block.tool_use_id);
      }
    } else if (event.type === "result") {
      transcript.result = event;
    }
  }
  return transcript;
}

function readModelUsage(raw: unknown): Record<string, AgentUsage> {
  if (!isRecord(raw)) return {};
  const usage: Record<string, AgentUsage> = {};
  for (const [model, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    usage[model] = {
      inputTokens: num(value.inputTokens),
      cacheWrite5mTokens: num(value.cacheCreationEphemeral5mInputTokens),
      cacheWrite1hTokens: num(value.cacheCreationEphemeral1hInputTokens),
      cacheReadTokens: num(value.cacheReadInputTokens),
      outputTokens: num(value.outputTokens),
    };
  }
  return usage;
}

const isInside = (root: string, candidate: string): boolean => {
  const resolved = path.resolve(root, candidate);
  return resolved === root || resolved.startsWith(root + path.sep);
};

/** A sample's answer and record, worked out from its transcript. */
export interface AgentSample {
  answer: ParsedAnswer | null;
  record: SampleRecord;
}

/**
 * Turns a finished session into a sample record.
 *
 * The sample fails when the session had a tool it should not have, connected
 * to a server, got an answer from a tool call that named a path outside its
 * directory, or ended without an answer in the required shape. A call outside
 * the directory that returned an error showed the agent nothing, so it is
 * counted but does not fail the sample. Error messages name no file, so they are safe to
 * publish in a run summary.
 */
export function readSample(index: number, output: string, treeDir: string, durationMs: number): AgentSample {
  const transcript = readTranscript(output);
  const result = transcript.result ?? {};
  const modelUsage = readModelUsage(result.modelUsage);

  // Claude Code may report the directory through a symlink, such as /tmp on macOS.
  const roots = [path.resolve(treeDir), ...(transcript.cwd ? [path.resolve(transcript.cwd)] : [])];
  // Claude Code saves a tool answer that is too long to show in full to a file
  // of its own, named after the call, and the agent reads it from there. That
  // file holds only what a search of the tree returned. The folder above it is
  // not the session id the start-up event reports, so the call id is the tie.
  const ownOutputs = new Set(transcript.callIds.map((id) => path.join("tool-results", `${id}.txt`)));
  const isOwnOutput = (named: string): boolean => ownOutputs.has(named.split(path.sep).slice(-2).join(path.sep));
  const ownOutputReads = transcript.toolPaths.filter((named) => isOwnOutput(named.path)).length;
  const outside = transcript.toolPaths.filter(
    (named) => !isOwnOutput(named.path) && !roots.some((root) => isInside(root, named.path)),
  );
  const failed = new Set(transcript.failedCalls);
  const outsidePaths = outside.filter((named) => !failed.has(named.callId)).map((named) => named.path);
  const refusedOutsidePaths = outside.filter((named) => failed.has(named.callId)).map((named) => named.path);
  const extraTools = transcript.tools.filter(
    (tool) => tool !== ANSWER_TOOL && !(AGENT_TOOLS as readonly string[]).includes(tool),
  );

  let costUsd: number | null = 0;
  for (const [model, usage] of Object.entries(modelUsage)) {
    const cost = agentCostUsd(model, transcript.requests.filter((r) => r.model === model), usage.outputTokens);
    costUsd = cost === null || costUsd === null ? null : costUsd + cost;
  }

  const stats: AgentSampleStats = {
    modelUsage,
    requests: transcript.requests.length,
    largestPromptTokens: transcript.requests.reduce((max, r) => Math.max(max, promptTokens(r)), 0),
    cliCostUsd: numOrNull(result.total_cost_usd),
    cliDurationMs: numOrNull(result.duration_ms),
    apiDurationMs: numOrNull(result.duration_api_ms),
    apiRetries: transcript.apiRetries,
    rateLimitWarnings: transcript.rateLimitWarnings,
    outsidePaths,
    refusedOutsidePaths,
    ownOutputReads,
    permissionDenials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0,
  };

  const usages = Object.values(modelUsage);
  const sum = (pick: (u: AgentUsage) => number): number => usages.reduce((total, u) => total + pick(u), 0);
  const prompt = sum((u) => u.inputTokens + u.cacheWrite5mTokens + u.cacheWrite1hTokens + u.cacheReadTokens);
  const completion = sum((u) => u.outputTokens);
  const details = isRecord(result.usage) && isRecord(result.usage.output_tokens_details) ? result.usage.output_tokens_details : {};
  // The same totals in the shape the reports already read.
  const usage: Usage | null =
    usages.length === 0
      ? null
      : {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
          cached_tokens: sum((u) => u.cacheReadTokens),
          reasoning_tokens: num(details.thinking_tokens),
        };

  let answer: ParsedAnswer | null = null;
  let error: string | null = null;
  if (transcript.result === null) error = "The session ended without a result.";
  else if (extraTools.length > 0) error = `The session had tools it should not have: ${extraTools.join(", ")}.`;
  else if (transcript.mcpServers.length > 0) error = "The session connected to an MCP server.";
  else if (outsidePaths.length > 0) error = `${outsidePaths.length} tool calls outside the agent's directory returned an answer.`;
  else if (result.is_error === true) error = `The session failed (${String(result.subtype ?? "unknown")}).`;
  else if (!isRecord(result.structured_output)) error = "The session returned no answer in the required shape.";
  else answer = parseAnswer(JSON.stringify(result.structured_output));

  return {
    answer,
    record: {
      index,
      error,
      finishReason: typeof result.terminal_reason === "string" ? result.terminal_reason : null,
      usage,
      durationMs,
      ...(costUsd === null || usages.length === 0 ? {} : { costUsd }),
      agent: stats,
    },
  };
}

/** Runs the executable in `cwd` and returns everything it wrote to standard output. */
function runProcess(bin: string, args: string[], cwd: string, timeoutMs: number): Promise<{ output: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (output += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ output, timedOut });
    });
  });
}

export interface AgentRunOptions {
  /** The directory the agent searches. It must hold exactly the bundle's files. */
  treeDir: string;
  outDir: string;
  passes: Pass[];
  samples: number;
  settings: AgentSettings;
  log: (message: string) => void;
}

/** Runs every pass through the agent, one sample at a time, and checks the answers against the bundle. */
export async function runAgentPasses(bundle: Bundle, options: AgentRunOptions): Promise<RunResult> {
  const rawDir = path.join(options.outDir, "raw");
  await mkdir(rawDir, { recursive: true });

  const results: PassResult[] = [];
  for (const target of options.passes) {
    const answers: ParsedAnswer[] = [];
    const samples: SampleRecord[] = [];
    for (let index = 0; index < options.samples; index++) {
      options.log(`${target.id}: sample ${index + 1} of ${options.samples}`);
      const started = performance.now();
      let sample: AgentSample;
      try {
        const { output, timedOut } = await runProcess(
          options.settings.bin,
          agentArgs(target, options.settings),
          options.treeDir,
          options.settings.timeoutMs,
        );
        await writeFile(path.join(rawDir, `${target.id}-${index + 1}.jsonl`), output);
        sample = readSample(index, output, options.treeDir, Math.round(performance.now() - started));
        if (timedOut) {
          sample = { answer: null, record: { ...sample.record, error: "The session exceeded the time limit and was stopped." } };
        }
      } catch (error) {
        sample = {
          answer: null,
          record: {
            index,
            error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
            finishReason: null,
            usage: null,
            durationMs: Math.round(performance.now() - started),
          },
        };
      }
      if (sample.record.error !== null) options.log(`${target.id}: sample ${index + 1} failed. ${sample.record.error}`);
      if (sample.answer) answers.push(sample.answer);
      samples.push(sample.record);
    }
    results.push(combine(bundle, target, answers, samples));
  }

  return {
    source: "agent",
    root: bundle.root,
    model: options.settings.model,
    effort: options.settings.effort,
    samplesPerPass: options.samples,
    createdAt: new Date().toISOString(),
    bundle: { files: bundle.files.length, estimatedTokens: bundle.estimatedTokens, skipped: bundle.skipped.length },
    passes: results,
  };
}
