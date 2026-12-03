#!/usr/bin/env node
/**
 * Stands in for the `claude` executable in tests.
 *
 * It replays test/fixtures/agent/session.jsonl, a reduced copy of a real
 * session's events, with the working directory filled in. Two environment
 * variables change the replay:
 *
 * - FAKE_CLAUDE_ANSWERS: JSON that maps a schema's first property name, such as
 *   "findings" or "mutants", to the answer the session should return.
 * - FAKE_CLAUDE_OUTSIDE_PATH: a path the session's Read call names instead of
 *   the real one, to imitate an agent that reads outside its directory.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const schema = JSON.parse(flag("--json-schema") ?? "{}") as { properties?: Record<string, unknown> };
const kind = Object.keys(schema.properties ?? {})[0] ?? "";
const answers = JSON.parse(process.env.FAKE_CLAUDE_ANSWERS ?? "{}") as Record<string, unknown>;
const outside = process.env.FAKE_CLAUDE_OUTSIDE_PATH;

const fixture = path.join(import.meta.dirname, "fixtures", "agent", "session.jsonl");
for (const line of readFileSync(fixture, "utf8").replaceAll("__TREE__", process.cwd()).split("\n")) {
  if (line === "") continue;
  const event = JSON.parse(line) as Record<string, unknown>;
  if (event.type === "result") event.structured_output = answers[kind];
  let text = JSON.stringify(event);
  if (outside) text = text.replaceAll(path.join(process.cwd(), "src", "math.js"), outside);
  process.stdout.write(`${text}\n`);
}
