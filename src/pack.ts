/**
 * Turns a directory into one text bundle the model can cite from.
 *
 * Every file is wrapped in a header and each line carries its line number, so
 * a finding can name a file and line that a script can check afterwards.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface PackOptions {
  /** Globs a file must match to be packed. An empty list means "everything". */
  include: string[];
  /** Globs that remove a file, added to DEFAULT_EXCLUDES. */
  exclude: string[];
  /** Files larger than this are skipped, because they are usually generated. */
  maxFileBytes: number;
  /** Number of marker files to spread through the bundle. See addCanaries. */
  canaries: number;
}

export interface PackedFile {
  path: string;
  lines: string[];
  bytes: number;
}

export interface Canary {
  name: string;
  value: string;
  path: string;
  /** Position in the bundle from 0 (start) to 1 (end). */
  depth: number;
}

export interface Bundle {
  root: string;
  files: PackedFile[];
  skipped: { path: string; reason: string }[];
  canaries: Canary[];
  text: string;
  estimatedTokens: number;
}

export const CANARY_DIR = "__savant_canary__";

/**
 * Generated output, dependencies, and files likely to hold secrets. Secrets
 * are excluded because the bundle is sent to an external service.
 */
export const DEFAULT_EXCLUDES = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/savant-runs/**",
  "**/*.min.*",
  "**/*.map",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/bun.lock",
  "**/bun.lockb",
  "**/uv.lock",
  "**/poetry.lock",
  "**/Cargo.lock",
  "**/Gemfile.lock",
  "**/composer.lock",
  "**/go.sum",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa*",
];

/**
 * SubQ documents no tokenizer, so this is a rough estimate of four characters
 * per token. The real count comes back in `usage.prompt_tokens`.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const toPosix = (p: string): string => p.split(path.sep).join("/");

export interface GitState {
  commit: string;
  /** Whether the working tree differs from that commit, untracked files included. */
  dirty: boolean;
}

/** The commit `root` is checked out at, or `null` when it is not inside a git repository. */
export function gitState(root: string): GitState | null {
  const git = (args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    return { commit: git(["rev-parse", "HEAD"]).trim(), dirty: git(["status", "--porcelain"]).trim().length > 0 };
  } catch {
    return null;
  }
}

/** Lists candidate files, using git when the directory is a repository so .gitignore is respected. */
async function listFiles(root: string): Promise<string[]> {
  try {
    const out = execFileSync(
      "git",
      ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 },
    );
    return out.split("\0").filter((p) => p.length > 0);
  } catch {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => toPosix(path.relative(root, path.join(e.parentPath, e.name))));
  }
}

const matchesAny = (file: string, globs: string[]): boolean =>
  globs.some((glob) => path.matchesGlob(file, glob));

/** A NUL byte in the first 8 KB is the usual sign of a binary file. */
const looksBinary = (buffer: Buffer): boolean => buffer.subarray(0, 8192).includes(0);

export function renderFile(file: PackedFile): string {
  const body = file.lines.map((line, i) => `${i + 1}|${line}`).join("\n");
  return `<<<FILE path="${file.path}" lines=${file.lines.length}>>>\n${body}\n<<<END FILE>>>`;
}

/**
 * Inserts small marker files at evenly spaced positions in the bundle.
 *
 * Each marker holds a random value the model cannot guess. Asking the model to
 * list them all measures whether recall drops with position in a long prompt.
 */
function addCanaries(files: PackedFile[], count: number): { files: PackedFile[]; canaries: Canary[] } {
  if (count <= 0) return { files, canaries: [] };
  const withCanaries = [...files];
  const canaries: Canary[] = [];
  // Insert from the end so earlier insertion indexes stay valid.
  for (let i = count - 1; i >= 0; i--) {
    const depth = count === 1 ? 0.5 : i / (count - 1);
    const name = `CANARY_${i + 1}`;
    const value = randomBytes(6).toString("hex");
    const canaryPath = `${CANARY_DIR}/canary-${i + 1}.txt`;
    const content = `${name} = ${value}`;
    withCanaries.splice(Math.round(depth * files.length), 0, {
      path: canaryPath,
      lines: [content],
      bytes: Buffer.byteLength(content),
    });
    canaries.unshift({ name, value, path: canaryPath, depth });
  }
  return { files: withCanaries, canaries };
}

export async function packCodebase(rootInput: string, options: PackOptions): Promise<Bundle> {
  const root = path.resolve(rootInput);
  const excludes = [...DEFAULT_EXCLUDES, ...options.exclude];
  // Sorted so the bundle is identical between runs, which keeps the prompt prefix cacheable.
  const candidates = (await listFiles(root)).map(toPosix).sort();

  const files: PackedFile[] = [];
  const skipped: Bundle["skipped"] = [];

  for (const file of candidates) {
    if (options.include.length > 0 && !matchesAny(file, options.include)) continue;
    if (matchesAny(file, excludes)) {
      skipped.push({ path: file, reason: "excluded by pattern" });
      continue;
    }
    const absolute = path.join(root, file);
    // git lists files that were deleted from the working tree but not yet staged.
    const stats = await lstat(absolute).catch(() => null);
    if (!stats?.isFile()) continue;
    if (stats.size > options.maxFileBytes) {
      skipped.push({ path: file, reason: `larger than ${options.maxFileBytes} bytes` });
      continue;
    }
    const buffer = await readFile(absolute);
    if (looksBinary(buffer)) {
      skipped.push({ path: file, reason: "binary" });
      continue;
    }
    const text = buffer.toString("utf8").replace(/\r\n/g, "\n");
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    files.push({ path: file, lines, bytes: buffer.byteLength });
  }

  const { files: finalFiles, canaries } = addCanaries(files, options.canaries);
  const text = finalFiles.map(renderFile).join("\n\n");

  return { root, files: finalFiles, skipped, canaries, text, estimatedTokens: estimateTokens(text) };
}

/** Line lookup used by the verifiers: file path to its lines. */
export function fileIndex(bundle: Bundle): Map<string, string[]> {
  return new Map(bundle.files.map((file) => [file.path, file.lines]));
}
