// quality.clones: js/clones.js executed on the host with the toolset's jscpd
// at the pinned version, no Docker. The answer goes through the reader the Run
// uses and the Check's interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import { npmTool } from "../toolset/npmtools.ts";
import "./all.ts";
import { projectContext, writeTree } from "./checks.testutil.ts";
import {
  cloneHelperInput,
  cloneTargets,
  interpretClones,
  parseCloneOutput,
} from "./clones.ts";
import { Input } from "./input.ts";

// A block of statements well above jscpd's default of 50 tokens and 5 lines.
const bigBlock = [
  "function total(items) {",
  "  let sum = 0;",
  "  for (const item of items) {",
  "    if (item.price > 0 && item.quantity > 0) {",
  "      sum += item.price * item.quantity;",
  "    } else {",
  "      sum -= item.discount || 0;",
  "    }",
  "  }",
  "  return sum;",
  "}",
].join("\n");

// Two lines: far below both defaults.
const smallBlock = "const limit = 10;\nconst offset = limit * 2;";

test("the helper reports the clone above the threshold of two prepared files and not the one below it, and the real reader returns the first only", (t) => {
  const dir = writeTree(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/first.js": `'use strict';\n${smallBlock}\n\nconst first = 1;\n\n${bigBlock}\nmodule.exports = { total, first, limit, offset };\n`,
    "src/second.js": `'use strict';\nconst second = 2;\n${smallBlock}\n\nconst other = [second];\n\n${bigBlock}\nmodule.exports = { total, other, limit, offset };\n`,
  });
  const project = discover(dir);
  const input = new Input({
    project,
    context: projectContext(project),
    originalPath: "/original",
    snapshotDir: dir,
  });
  const [source, test] = cloneTargets(project);
  assert.deepEqual(source, ["src/first.js", "src/second.js"]);
  const document = JSON.parse(
    cloneHelperInput(source, test).toString("utf8"),
  ) as { jscpd: string; root: string };
  document.jscpd = `${toolsetModules()}/jscpd/run-jscpd.js`;
  document.root = dir;

  const answer = runHelper(t, "clones.js", JSON.stringify(document));
  assert.equal(answer.status, 0, answer.stderr);
  const out = parseCloneOutput(answer.stdout);

  assert.equal(out.version, npmTool("jscpd")?.version, "the pinned jscpd");
  const sourceGroup = out.groups.find((g) => g.name === "source");
  assert.ok(sourceGroup);
  assert.equal(sourceGroup.error, "");
  assert.equal(
    sourceGroup.unreadable,
    "",
    "the real report has the shape the helper checks",
  );
  assert.equal(sourceGroup.files, 2);
  assert.equal(sourceGroup.clones.length, 1, "the big block only");
  const [clone] = sourceGroup.clones;
  assert.ok(clone);
  assert.deepEqual(
    [clone.first.path, clone.second.path],
    ["src/first.js", "src/second.js"],
  );
  assert.ok(clone.tokens >= 50, "above the threshold");
  assert.match(clone.fragment, /sum \+= item\.price/);
  assert.doesNotMatch(clone.fragment, /limit \* 2/, "not the small block");
  const testGroup = out.groups.find((g) => g.name === "test");
  assert.ok(testGroup);
  assert.equal(testGroup.files, 0);

  // The Check reads it as one Finding at the first file and the second.
  const res = interpretClones(input, out);
  const findings = res.findings ?? [];
  assert.deepEqual(
    findings.map((f) => [f.rule_id, f.locations.map((l) => l.path)]),
    [["clone.source", ["src/first.js", "src/second.js"]]],
  );
});

// --- The thresholds the helper passes (spec report-contract, ticket 20,
// finding Q15). Each one at work against the real jscpd. The mode is the one
// of the four with no test of its own here: jscpd 5.4.2 finds the same clones
// for JavaScript in mild, weak and strict mode (blank lines, comments and
// indentation differing were tried), and rejects any other word, so every test
// below also shows that the pinned jscpd accepts `--mode mild`. The call itself
// is asserted in clones_helper.test.ts. ---

/**
 * clonedPaths runs js/clones.js on the files with the pinned jscpd and returns
 * the clones of the source group as "path:path" pairs plus the tokens of each.
 */
function clonedPaths(
  t: TestContext,
  files: Record<string, string>,
): { pairs: string[]; tokens: number[]; filesNamed: number } {
  const dir = writeTree(t, files);
  const source = Object.keys(files).sort();
  const document = JSON.parse(
    cloneHelperInput(source, []).toString("utf8"),
  ) as { jscpd: string; root: string };
  document.jscpd = `${toolsetModules()}/jscpd/run-jscpd.js`;
  document.root = dir;
  const answer = runHelper(t, "clones.js", JSON.stringify(document));
  assert.equal(answer.status, 0, answer.stderr);
  const group = parseCloneOutput(answer.stdout).groups.find(
    (g) => g.name === "source",
  );
  assert.ok(group);
  assert.equal(group.error, "");
  assert.equal(group.unreadable, "");
  return {
    pairs: group.clones.map((c) => `${c.first.path}:${c.second.path}`),
    tokens: group.clones.map((c) => c.tokens),
    filesNamed: group.files,
  };
}

/** statements are `count` lines of six tokens each. */
function statements(count: number): string {
  let out = "";
  for (let i = 0; i < count; i++) {
    out += `  total${String(i)} = total${String(i)} + ${String(i)};\n`;
  }
  return out;
}

/**
 * twoFilesSharing writes two files that share `body` and differ before its
 * first and after its last token, so the shared run is exactly the body.
 */
function twoFilesSharing(body: string): Record<string, string> {
  return {
    "src/a.js": `const a = 1\nconst b = 2\n${body}export default 'first';\n`,
    "src/b.js": `let c = []\nlet d = {}\n${body}module.exports = 'second';\n`,
  };
}

/** bodyOfTokens is a body of 36 + 2n (+1) tokens, at least 36. */
function bodyOfTokens(tokens: number): string {
  // Six lines of six tokens, then lines of two tokens (`yN;`) and one of one.
  let body = statements(6);
  let left = tokens - 36;
  let i = 0;
  while (left >= 2) {
    body += `  y${String(i++)};\n`;
    left -= 2;
  }
  if (left === 1) body += "  last\n";
  return body;
}

void test("a clone of 49 tokens is not reported and one of 50 is: the helper passes --min-tokens 50", (t) => {
  const forty9 = clonedPaths(t, twoFilesSharing(bodyOfTokens(49)));
  assert.deepEqual(forty9.pairs, []);
  const fifty = clonedPaths(t, twoFilesSharing(bodyOfTokens(50)));
  assert.deepEqual(fifty.pairs, ["src/a.js:src/b.js"]);
  assert.equal(fifty.tokens[0], 50);
});

void test("a clone of 4 lines is not reported and one of 5 is, however many tokens it has: the helper passes --min-lines 5", (t) => {
  // Lines of 13 tokens: four lines hold 52 tokens, above the token threshold.
  const wide = (lines: number): string => {
    let out = "";
    for (let i = 0; i < lines; i++) {
      const n = String(i);
      out += `  v${n} = a${n} + b${n} + c${n} + d${n} + e${n} + f${n};\n`;
    }
    return out;
  };
  assert.deepEqual(clonedPaths(t, twoFilesSharing(wide(4))).pairs, []);
  assert.deepEqual(clonedPaths(t, twoFilesSharing(wide(5))).pairs, [
    "src/a.js:src/b.js",
  ]);
});

void test("a file above 1 MiB is skipped and one of exactly 1 MiB is read: the helper passes --max-size in bytes", (t) => {
  const mib = 1024 * 1024;
  const body = statements(10);
  // The padding is one comment line, which is no clone of its own.
  const padTo = (size: number): string => {
    const head = `const a = 1\nconst b = 2\n${body}export default 'first';\n`;
    const pad = "//" + "x".repeat(size - Buffer.byteLength(head) - 3) + "\n";
    assert.equal(Buffer.byteLength(head + pad), size);
    return head + pad;
  };
  const other = `let c = []\nlet d = {}\n${body}module.exports = 'second';\n`;
  const exact = clonedPaths(t, { "src/a.js": padTo(mib), "src/b.js": other });
  assert.deepEqual(exact.pairs, ["src/a.js:src/b.js"], "1 MiB is read");
  const above = clonedPaths(t, {
    "src/a.js": padTo(mib + 1),
    "src/b.js": other,
  });
  assert.equal(above.filesNamed, 2, "both files are handed to jscpd");
  assert.deepEqual(above.pairs, [], "1 MiB and a byte is skipped");
});
