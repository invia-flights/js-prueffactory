// deps.engines against the pinned eslint-plugin-n, on the host without Docker
// (spec 19, ticket 16; finding Q12). Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { npmTool } from "../toolset/npmtools.ts";
import "./all.ts";
import {
  depsEnginesID,
  interpretDepsEngines,
  judgedNodeVersion,
} from "./deps_engines.ts";
import { runESLint } from "./eslint_toolset.testutil.ts";
import { typesInput } from "./types.testutil.ts";

// process.features.typescript came with Node 24.12.
const usesNode24Api =
  "'use strict';\nmodule.exports = process.features.typescript;\n";

test("a package that says >=22 is judged against 22.0.0: an API of Node 24 is a warning that names that version", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0","engines":{"node":">=22"}}',
    "src/find.js": usesNode24Api,
  });

  assert.equal(judgedNodeVersion(input), "22.0.0");
  const res = interpretDepsEngines(input, runESLint(t, input, [depsEnginesID]));

  const hits = res.findings ?? [];
  assert.deepEqual(
    hits.map((h) => [h.rule_id, h.severity, h.locations[0]?.path]),
    [["n/no-unsupported-features/node-builtins", "warning", "src/find.js"]],
  );
  assert.match(hits[0]?.message ?? "", /process\.features\.typescript/);
  assert.match(
    hits[0]?.message ?? "",
    /'22\.0\.0'/,
    "the version it judges by",
  );
});

test("the same API is no finding for a package whose lowest version already has it", (t) => {
  const input = typesInput(t, {
    "package.json":
      '{"name":"x","version":"1.0.0","engines":{"node":">=24.12"}}',
    "src/find.js": usesNode24Api,
  });

  const res = interpretDepsEngines(input, runESLint(t, input, [depsEnginesID]));

  assert.deepEqual(res.findings, []);
});

test("a package without engines.node is judged against the Node version of its Context", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/find.js": usesNode24Api,
  });

  // The default Node 24 is the exact version of its pinned image.
  assert.equal(judgedNodeVersion(input), "24.22.1");
  const res = interpretDepsEngines(input, runESLint(t, input, [depsEnginesID]));

  assert.deepEqual(res.findings, [], "Node 24.22.1 has it");
});

// The versions the Limitation names come from the plugin's own data: the
// helper reads them. This test names the pinned release and what its data
// holds, so that a bump of the pin fails it until someone has read the new
// data again; the Seam A tests (deps_engines.test.ts) show that the Limitation
// states whatever the helper reads.
test("the helper reads how far the data of the pinned plugin reaches, and the Limitation states it", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/ok.js": "'use strict';\nmodule.exports = 1;\n",
  });

  const run = runESLint(t, input, [depsEnginesID]);

  assert.equal(
    npmTool("eslint-plugin-n")?.version,
    "18.5.0",
    "the pin moved: read the Node versions in the data of the new release again and update this test",
  );
  // The ES builtins of the plugin stop at Node 21.0.0, the Node modules go on
  // to 26.12.0; the syntax data stops at 22.0.0.
  assert.deepEqual(run.output.node_coverage, {
    builtins: "21.0.0",
    syntax: "22.0.0",
  });
  const res = interpretDepsEngines(input, run);
  assert.deepEqual(
    (res.limitations ?? []).map((l) => [l.reason_code, l.message]),
    [
      [
        "node_features_not_covered",
        "The pinned eslint-plugin-n knows Node builtins up to 21.0.0 and syntax up to 22.0.0. Newer features that Node 24 lacks are not reported.",
      ],
    ],
  );
});

test("an ES builtin of Node 23 is not known to the pinned plugin, which is the gap the Limitation names", (t) => {
  // Promise.try is in Node 24 and not in Node 22. The data of the pinned
  // es-builtins rule stops at Node 21, so nothing is reported; when a new
  // release of the plugin knows it, the test fails, and the Limitation text
  // and the README have to be read again.
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0","engines":{"node":">=22"}}',
    "src/try.js":
      "'use strict';\nmodule.exports = () => Promise.try(() => 1);\n",
  });

  const run = runESLint(t, input, [depsEnginesID]);
  const res = interpretDepsEngines(input, run);

  assert.deepEqual(res.findings, []);
  assert.equal(run.output.node_coverage?.builtins, "21.0.0");
});

test("the helper has no coverage to report when no group uses the plugin", (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0"}',
    "src/ok.js": "'use strict';\nmodule.exports = 1;\n",
  });

  const run = runESLint(t, input, ["lint.correctness"]);

  assert.equal(run.output.node_coverage, null);
});
