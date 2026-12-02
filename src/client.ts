/**
 * Minimal client for SubQ's Chat Completions endpoint.
 *
 * Request and response fields follow https://docs.subq.ai/endpoints/chat-completions-api.
 * The docs describe the streaming format only partly: they state that
 * `choices[0].delta.reasoning` arrives before `choices[0].delta.content`, and
 * that the stream ends with `data: [DONE]`. They do not say whether streamed
 * chunks carry `finish_reason` or `usage`. This client reads both when a chunk
 * has them and reports `null` when it does not. A non-streaming request returns
 * the fully documented shape.
 */
import type { Usage } from "./types.ts";

export const DEFAULT_BASE_URL = "https://api.subq.ai/v1";
export const DEFAULT_MODEL = "subq-savant-1.4";
/** Input and output share this window. */
export const CONTEXT_WINDOW_TOKENS = 4_000_000;

/** Statuses the docs say to retry with backoff. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504, 529]);

export type ReasoningEffort = "low" | "high" | "max";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ChatMessage {
  role: "system" | "user";
  content: string | TextPart[];
}

export interface CompletionRequest {
  model: string;
  messages: ChatMessage[];
  max_tokens: number;
  reasoning_effort: ReasoningEffort;
  response_format: {
    type: "json_schema";
    json_schema: { name: string; strict: boolean; schema: Record<string, unknown> };
  };
  store: boolean;
  stream: boolean;
}

export interface CompletionResult {
  content: string | null;
  reasoning: string | null;
  finishReason: string | null;
  /** `null` when a streamed response carried no usage. */
  usage: Usage | null;
}

export interface ClientOptions {
  apiKey: string;
  baseUrl: string;
  /** Total tries per request, including the first. */
  maxAttempts: number;
  /** Base delay for exponential backoff. Tests set this to 0. */
  retryDelayMs: number;
  /**
   * Give up on a streamed attempt when no bytes arrive for this long. The clock
   * restarts on every chunk, so a long response that keeps streaming is never
   * cut off. Not applied to a non-streaming request, which is silent until its
   * one response arrives.
   */
  stallTimeoutMs: number;
  onProgress?: (progress: { reasoningChars: number; contentChars: number }) => void;
  onRetry?: (attempt: number, reason: string) => void;
}

export class SubqApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly param: string | null;

  constructor(status: number, message: string, code: string | null, param: string | null) {
    super(message);
    this.name = "SubqApiError";
    this.status = status;
    this.code = code;
    this.param = param;
  }
}

/** The stream closed before `data: [DONE]`, which the docs say to treat as a failure. */
export class IncompleteStreamError extends Error {
  constructor() {
    super("The stream ended before `data: [DONE]`.");
    this.name = "IncompleteStreamError";
  }
}

/** A streamed response went silent for longer than `stallTimeoutMs`. */
export class StalledStreamError extends Error {
  constructor(timeoutMs: number) {
    super(`No data arrived for ${Math.round(timeoutMs / 1000)} seconds.`);
    this.name = "StalledStreamError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const numberOr = (value: unknown, fallback: number): number =>
  typeof value === "number" ? value : fallback;

function parseUsage(raw: unknown): Usage | null {
  if (!isRecord(raw)) return null;
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const completionDetails = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : {};
  return {
    prompt_tokens: numberOr(raw.prompt_tokens, 0),
    completion_tokens: numberOr(raw.completion_tokens, 0),
    total_tokens: numberOr(raw.total_tokens, 0),
    cached_tokens: numberOr(promptDetails.cached_tokens, 0),
    reasoning_tokens: numberOr(completionDetails.reasoning_tokens, 0),
  };
}

async function toApiError(response: Response): Promise<SubqApiError> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && isRecord(body.error)) {
      const { message, code, param } = body.error;
      return new SubqApiError(
        response.status,
        typeof message === "string" ? message : text,
        typeof code === "string" ? code : null,
        typeof param === "string" ? param : null,
      );
    }
  } catch {
    // Fall through: the body was not the documented JSON error shape.
  }
  return new SubqApiError(response.status, text || response.statusText, null, null);
}

function firstChoice(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body) || !Array.isArray(body.choices)) return null;
  const choice: unknown = body.choices[0];
  return isRecord(choice) ? choice : null;
}

function readJsonResponse(body: unknown): CompletionResult {
  const choice = firstChoice(body);
  const message = choice && isRecord(choice.message) ? choice.message : {};
  return {
    content: typeof message.content === "string" ? message.content : null,
    reasoning: typeof message.reasoning === "string" ? message.reasoning : null,
    finishReason: choice && typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    usage: parseUsage(isRecord(body) ? body.usage : null),
  };
}

async function readStream(
  response: Response,
  onProgress: ClientOptions["onProgress"],
  onBytes: () => void,
): Promise<CompletionResult> {
  if (!response.body) throw new IncompleteStreamError();

  let content = "";
  let reasoning = "";
  let finishReason: string | null = null;
  let usage: Usage | null = null;
  let done = false;

  const handleEvent = (event: string): void => {
    // An event is one or more lines. Lines starting with ":" are comments such as keepalives.
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data.length === 0) return;
    if (data === "[DONE]") {
      done = true;
      return;
    }
    const chunk: unknown = JSON.parse(data);
    const choice = firstChoice(chunk);
    if (choice) {
      const delta = isRecord(choice.delta) ? choice.delta : {};
      if (typeof delta.reasoning === "string") reasoning += delta.reasoning;
      if (typeof delta.content === "string") content += delta.content;
      if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
    }
    if (isRecord(chunk) && chunk.usage != null) usage = parseUsage(chunk.usage) ?? usage;
    onProgress?.({ reasoningChars: reasoning.length, contentChars: content.length });
  };

  let buffer = "";
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    onBytes();
    buffer += decoder.decode(bytes, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() ?? "";
    for (const event of events) handleEvent(event);
  }
  if (buffer.trim().length > 0) handleEvent(buffer);
  if (!done) throw new IncompleteStreamError();

  return {
    content: content.length > 0 ? content : null,
    reasoning: reasoning.length > 0 ? reasoning : null,
    finishReason,
    usage,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Aborts `signal` when `restart` has not been called for `timeoutMs`. The abort
 * reason is a StalledStreamError, which fetch and the body reader then throw.
 */
function stallWatch(timeoutMs: number): { signal: AbortSignal; restart: () => void; stop: () => void } {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const stop = (): void => clearTimeout(timer);
  const restart = (): void => {
    stop();
    timer = setTimeout(() => controller.abort(new StalledStreamError(timeoutMs)), timeoutMs);
  };
  return { signal: controller.signal, restart, stop };
}

/**
 * Sends one completion request and retries failures the docs call temporary.
 *
 * A 4xx other than 429 is never retried, because the same request would fail
 * the same way.
 */
export async function complete(
  request: CompletionRequest,
  options: ClientOptions,
): Promise<CompletionResult> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = JSON.stringify(request);

  for (let attempt = 1; ; attempt++) {
    // Each attempt gets its own watch, because an aborted signal stays aborted.
    const watch = request.stream ? stallWatch(options.stallTimeoutMs) : null;
    try {
      // Started before fetch, so it also covers the wait for the response headers.
      watch?.restart();
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
        },
        body,
        ...(watch ? { signal: watch.signal } : {}),
      });
      if (!response.ok) throw await toApiError(response);
      return request.stream
        ? await readStream(response, options.onProgress, () => watch?.restart())
        : readJsonResponse(await response.json());
    } catch (error) {
      const retryable =
        error instanceof IncompleteStreamError ||
        error instanceof StalledStreamError ||
        (error instanceof SubqApiError && RETRYABLE_STATUSES.has(error.status)) ||
        // fetch reports network failures as a TypeError.
        error instanceof TypeError;
      if (!retryable || attempt >= options.maxAttempts) throw error;
      options.onRetry?.(attempt, error instanceof Error ? error.message : String(error));
      await sleep(options.retryDelayMs * 2 ** (attempt - 1));
    } finally {
      watch?.stop();
    }
  }
}

/** US dollars per one million tokens, from https://docs.subq.ai/using-the-api/models/. */
export const RATES = { input: 0.1, cachedInput: 0.01, output: 0.5 } as const;

export function costUsd(usage: Usage): number {
  const uncachedInput = usage.prompt_tokens - usage.cached_tokens;
  return (
    (uncachedInput * RATES.input +
      usage.cached_tokens * RATES.cachedInput +
      usage.completion_tokens * RATES.output) /
    1_000_000
  );
}
