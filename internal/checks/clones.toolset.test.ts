// quality.clones: js/clones.js executed on the host with the toolset's jscpd
// at the pinned version, no Docker. The answer goes through the reader the Run
// uses and the Check's interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test } from "node:test";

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
