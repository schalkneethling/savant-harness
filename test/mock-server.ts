/**
 * A local stand-in for SubQ's Chat Completions endpoint, used by the tests.
 *
 * It returns the documented response shapes. Whether real streamed chunks
 * carry `finish_reason` and `usage` is not documented, so `includeUsage` lets
 * a test cover both cases.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockOptions {
  /** Answer to return, keyed by the `response_format.json_schema.name` of the request. */
  answers: Record<string, unknown>;
  /** End this many streamed responses early, without `data: [DONE]`. */
  truncateFirst?: number;
  /** Put `usage` on the last streamed chunk. Default true. */
  includeUsage?: boolean;
  /** Go silent after the first chunk of this many streamed responses, leaving the connection open. */
  stallFirst?: number;
  /** Reply to every request with this error. */
  fail?: { status: number; code: string; message: string };
  /** Return no content and `finish_reason: "length"`, as when reasoning uses all of max_tokens. */
  reasoningOnly?: boolean;
}

export interface MockServer {
  url: string;
  /** Parsed request bodies, in arrival order. */
  requests: Record<string, any>[];
  headers: IncomingMessage["headers"][];
  close: () => Promise<void>;
}

const USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 200,
  total_tokens: 1200,
  prompt_tokens_details: { cached_tokens: 900 },
  completion_tokens_details: { reasoning_tokens: 150 },
};

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

export async function startMock(options: MockOptions): Promise<MockServer> {
  const requests: MockServer["requests"] = [];
  const headers: MockServer["headers"] = [];
  let truncationsLeft = options.truncateFirst ?? 0;
  let stallsLeft = options.stallFirst ?? 0;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = JSON.parse(await readBody(request));
    requests.push(body);
    headers.push(request.headers);

    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    if (options.fail) {
      response.writeHead(options.fail.status, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error: { message: options.fail.message, type: "invalid_request_error", code: options.fail.code },
        }),
      );
      return;
    }

    const content = options.reasoningOnly
      ? null
      : JSON.stringify(options.answers[body.response_format.json_schema.name] ?? {});
    const finishReason = options.reasoningOnly ? "length" : "stop";

    if (!body.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          model: body.model,
          choices: [
            { index: 0, message: { role: "assistant", content, reasoning: "thinking" }, finish_reason: finishReason },
          ],
          usage: USAGE,
        }),
      );
      return;
    }

    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (chunk: unknown): void => {
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };
    response.write(": keepalive\n\n");
    send({ choices: [{ index: 0, delta: { reasoning: "thinking" } }] });
    if (truncationsLeft > 0) {
      truncationsLeft--;
      response.end();
      return;
    }
    if (stallsLeft > 0) {
      stallsLeft--;
      return;
    }
    if (content !== null) {
      const middle = Math.floor(content.length / 2);
      send({ choices: [{ index: 0, delta: { content: content.slice(0, middle) } }] });
      send({ choices: [{ index: 0, delta: { content: content.slice(middle) } }] });
    }
    send({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      ...(options.includeUsage === false ? {} : { usage: USAGE }),
    });
    response.end("data: [DONE]\n\n");
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    headers,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        // A stalled response keeps its connection open, and close() waits for open connections.
        server.closeAllConnections();
      }),
  };
}
