// A comment or a doc that sends a reader to a file the repository does not
// have is a gap that no ticket tracks. Nine comments once cited a list of known
// Go bugs, "for a later spec", that was never added; the open gaps live in the
// issue tracker, and the code says in its own words what a gap is. This test
// fails on any source or doc that names that file again.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

// Written in two parts so that this file does not name the file it forbids.
const missingFile = "traps" + ".md";

const textExtensions = new Set([
  ".ts",
  ".js",
  ".md",
  ".json",
  ".yml",
  ".yaml",
  ".sh",
  ".txt",
  ".toml",
]);
const skippedFolders = new Set([
  ".git",
  ".scratch",
  "node_modules",
  "coverage",
  "toolset-install",
  ".claude", // agent worktrees: other branches' checkouts, git-excluded
]);

/** mentions returns the 1-based numbers of the lines of text that name the missing file. */
function mentions(text: string): number[] {
  const found: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.includes(missingFile)) found.push(i + 1);
  });
  return found;
}

/** walk lists the text files of the working tree that the scan reads. */
function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedFolders.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (
      entry.isFile() &&
      textExtensions.has(extname(entry.name)) &&
      entry.name !== "package-lock.json"
    ) {
      out.push(join(dir, entry.name));
    }
  }
}

test("the scan finds a mention of the missing file in a comment", () => {
  assert.deepEqual(
    mentions(`a\n// see ${missingFile} for a later spec\nb`),
    [2],
  );
  assert.deepEqual(mentions("// the rounding traps of a function\n"), []);
});

test("no source or doc points to a file of known gaps that the repository does not have", () => {
  const files: string[] = [];
  walk(root, files);
  assert.ok(files.length > 100, "the scan reads the repository's files");
  const hits = files.flatMap((file) =>
    mentions(readFileSync(file, "utf8")).map(
      (line) => `${relative(root, file)}:${String(line)}`,
    ),
  );
  assert.deepEqual(hits, [], "state the gap in the comment instead");
});
