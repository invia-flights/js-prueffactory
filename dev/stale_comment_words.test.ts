// A comment says what holds today. It does not name a milestone that has
// passed, a ticket number of a tracker that the repository does not hold, or
// a command (`go run`) and a place ("the Go side") that no longer exist.
// Comments that explain an oracle and name the Go build as the source of a
// recorded answer stay: they do not match these patterns. The patterns are in
// one place, here; a comment that has to name one of the words goes into
// `allowedFiles` with its reason.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

const stalePatterns: readonly (readonly [string, RegExp])[] = [
  ["a milestone", /\bmilestones?\b/i],
  ["a ticket number", /\btickets?\s+#?\d+/i],
  ["go run", /\bgo run\b/],
  ["the Go side", /\bthe Go side\b/],
];

// Files whose comments may name a pattern, each with its reason.
const allowedFiles = new Map<string, string>([
  ["dev/stale_comment_words.test.ts", "this file names the words to find them"],
  [
    "internal/cli/wording.test.ts",
    "its tests check that no text of the Report names a milestone",
  ],
]);

const sourceExtensions = new Set([".ts", ".js", ".mjs", ".sh"]);
const skippedFolders = new Set([
  ".git",
  ".scratch",
  "node_modules",
  "coverage",
  "toolset-install",
  "testdata", // projects and recorded answers, not the tool's own code
  ".claude", // agent worktrees: other branches' checkouts, git-excluded
]);

/** commentText returns the text of a line that is only a comment, or undefined. */
function commentText(line: string): string | undefined {
  const t = line.trimStart();
  if (t.startsWith("//") || t.startsWith("#") || t.startsWith("/*")) return t;
  if (t.startsWith("*")) return t;
  return undefined;
}

/** staleWords returns what each comment line of text names, as "line: what". */
function staleWords(text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, i) => {
    const comment = commentText(line);
    if (comment === undefined) return;
    for (const [what, pattern] of stalePatterns) {
      if (pattern.test(comment)) found.push(`${String(i + 1)}: ${what}`);
    }
  });
  return found;
}

/** walk lists the source files of the working tree that the scan reads. */
function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedFolders.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (entry.isFile() && sourceExtensions.has(extname(entry.name))) {
      out.push(join(dir, entry.name));
    }
  }
}

test("the scan finds a milestone, a ticket number, go run and the Go side in comments", () => {
  assert.deepEqual(staleWords("// planned for milestone 2\n"), [
    "1: a milestone",
  ]);
  assert.deepEqual(staleWords("x\n  // arrives with ticket 22\n"), [
    "2: a ticket number",
  ]);
  assert.deepEqual(staleWords(" * (spec 25, Ticket #13)\n"), [
    "1: a ticket number",
  ]);
  assert.deepEqual(staleWords("# `go run ./dev/x` refreshes it\n"), [
    "1: go run",
  ]);
  assert.deepEqual(staleWords("/* the Go side redacts it */\n"), [
    "1: the Go side",
  ]);
});

test("the scan leaves alone code, a Go oracle comment and a word that only looks alike", () => {
  assert.deepEqual(staleWords('const milestone = "ticket 1";\n'), []);
  assert.deepEqual(staleWords("// Go: TestMilestoneOne in x_test.go\n"), []);
  assert.deepEqual(staleWords("// the Go build recorded this answer\n"), []);
  assert.deepEqual(staleWords("// a ticketing system and tickets\n"), []);
});

test("no comment of the tool's sources names a milestone, a ticket number, go run or the Go side", () => {
  const files: string[] = [];
  walk(root, files);
  assert.ok(files.length > 500, "the scan reads the repository's sources");
  const hits = files
    .map((file) => relative(root, file))
    .filter((file) => !allowedFiles.has(file))
    .flatMap((file) =>
      staleWords(readFileSync(join(root, file), "utf8")).map(
        (hit) => `${file}:${hit}`,
      ),
    );
  assert.deepEqual(hits, [], "state the rule that holds today in the comment");
});
