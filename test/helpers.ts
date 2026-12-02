import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const FIXTURE = path.join(import.meta.dirname, "fixtures", "sample-app");

/** Copies the fixture to a temporary directory so a test can change it. */
export async function copyFixture(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "savant-harness-"));
  await cp(FIXTURE, dir, { recursive: true });
  return dir;
}

/**
 * Runs the fixture's own tests.
 *
 * Node sets NODE_TEST_CONTEXT in the environment of a test run, and a nested
 * `node --test` that inherits it exits 0 even when a test fails. Removing the
 * variable makes the nested run behave as it does outside these tests.
 */
export const FIXTURE_TEST_COMMAND = "env -u NODE_TEST_CONTEXT node --test src/";
