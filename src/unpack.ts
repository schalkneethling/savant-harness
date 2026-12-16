/**
 * Writes the files of a bundle back to a directory.
 *
 * An agent that searches this directory reads exactly the files the bundle
 * held, so both approaches are compared on the same code.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { CANARY_DIR, type PackedFile } from "./pack.ts";

const HEADER = /^<<<FILE path="(.*)" lines=(\d+)>>>$/;
const FOOTER = "<<<END FILE>>>";

/**
 * Reads the files out of bundle text, the reverse of `renderFile`.
 *
 * The line count in each header says how many lines belong to the file, so a
 * file whose own content looks like a header or footer is still read whole.
 */
export function parseBundle(text: string): PackedFile[] {
  const lines = text.split("\n");
  const files: PackedFile[] = [];
  let at = 0;
  while (at < lines.length) {
    const header = lines[at] ?? "";
    if (header === "") {
      at++;
      continue;
    }
    const match = HEADER.exec(header);
    if (!match) throw new Error(`Line ${at + 1} of the bundle is not a file header.`);
    const filePath = match[1] ?? "";
    const count = Number(match[2]);
    const body = lines.slice(at + 1, at + 1 + count).map((line, i) => {
      const prefix = `${i + 1}|`;
      if (!line.startsWith(prefix)) {
        throw new Error(`Line ${at + 2 + i} of the bundle does not start with "${prefix}".`);
      }
      return line.slice(prefix.length);
    });
    if (body.length !== count || lines[at + 1 + count] !== FOOTER) {
      throw new Error(`The file ${filePath} in the bundle does not end after its ${count} lines.`);
    }
    files.push({ path: filePath, lines: body, bytes: Buffer.byteLength(body.join("\n")) });
    at += count + 2;
  }
  return files;
}

/**
 * Writes every file of the bundle under `outDir` and returns the paths written.
 *
 * Marker files are left out, because they are not part of the codebase. Paths
 * come from the bundle text, so one that would land outside `outDir` is refused.
 */
export async function unpackBundle(text: string, outDir: string): Promise<string[]> {
  const root = path.resolve(outDir);
  const written: string[] = [];
  for (const file of parseBundle(text)) {
    if (file.path.startsWith(`${CANARY_DIR}/`)) continue;
    const target = path.resolve(root, file.path);
    if (!target.startsWith(root + path.sep)) {
      throw new Error(`The bundle names a file outside the output directory: ${file.path}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${file.lines.join("\n")}\n`);
    written.push(file.path);
  }
  return written;
}

/**
 * Checks that `dir` holds exactly the bundle's files with the bundle's content.
 * Returns one line per difference, so an empty list means the two match.
 */
export async function treeDifferences(text: string, dir: string): Promise<string[]> {
  const root = path.resolve(dir);
  const expected = new Map(
    parseBundle(text)
      .filter((file) => !file.path.startsWith(`${CANARY_DIR}/`))
      .map((file) => [file.path, `${file.lines.join("\n")}\n`]),
  );
  const present = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));

  const differences: string[] = [];
  for (const file of present) {
    if (!expected.has(file)) differences.push(`${file} is not in the bundle.`);
  }
  for (const [file, content] of expected) {
    const actual = await readFile(path.join(root, file), "utf8").catch(() => null);
    if (actual === null) differences.push(`${file} is missing.`);
    else if (actual !== content) differences.push(`${file} differs from the bundle.`);
  }
  return differences;
}
