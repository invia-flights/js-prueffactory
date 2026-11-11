// modules.cycles: js/depcruise.js executed on the host with the toolset's
// dependency-cruiser at the pinned version and the Check's own rule file
// (config/depcruise.json), no Docker. The answer goes through the reader the
// Run uses and the Check's interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { runHelper, toolsetModules } from "../testkit/toolset.testutil.ts";
import { npmTool } from "../toolset/npmtools.ts";
import "./all.ts";
import {
  cruiseTargets,
  cyclesEntryPoints,
  interpretCycles,
  parseCruiseResult,
} from "./modules_cycles.ts";
import { packageFolder } from "./eslint_run.ts";
import { typesInput } from "./types.testutil.ts";

const rules = join(import.meta.dirname, "config", "depcruise.json");

test("the helper with the Check's rules finds a cycle and an import of a package that is not declared, and the real reader returns both", async (t) => {
  const input = typesInput(t, {
    "package.json": '{"name":"x","version":"1.0.0","main":"src/a.js"}',
    "src/a.js":
      "'use strict';\nconst b = require('./b.js');\nmodule.exports = () => b();\n",
    "src/b.js":
      "'use strict';\nconst a = require('./a.js');\nmodule.exports = () => a;\n",
    "src/c.js":
      "'use strict';\nconst pad = require('left-pad-not-declared');\nmodule.exports = pad;\n",
  });
  const [targets, held] = cruiseTargets(input.context);
  assert.deepEqual(targets, ["src/a.js", "src/b.js", "src/c.js"]);

  const answer = runHelper(
    t,
    "depcruise.js",
    JSON.stringify({
      depcruise: join(
        toolsetModules(),
        "dependency-cruiser",
        "bin",
        "dependency-cruiser.mjs",
      ),
      config: rules,
      root: packageFolder(input),
      files: targets,
    }),
  );
  assert.equal(answer.status, 0, answer.stderr);
  const out = parseCruiseResult(answer.stdout);

  assert.equal(out.error, "");
  assert.equal(out.version, npmTool("dependency-cruiser")?.version);
  // The three files and the one module that did not resolve.
  assert.equal(out.total_cruised, 4);
  assert.deepEqual(
    out.violations.map((v) => [v.rule, v.from, v.cycle]),
    [["no-circular", "src/a.js", ["src/b.js", "src/a.js"]]],
    "the cycle, once",
  );
  assert.deepEqual(out.unresolved, [
    { from: "src/c.js", module: "left-pad-not-declared" },
  ]);

  // The Check reads both: one Finding for the cycle, a Limitation for the
  // import that cannot be resolved.
  const entries = await cyclesEntryPoints(
    new AbortController().signal,
    input,
    targets,
  );
  const res = interpretCycles(input, out, held, entries);
  assert.deepEqual(
    (res.findings ?? []).map((f) => [f.rule_id, f.locations[0]?.path]),
    [["circular-import", "src/a.js"]],
  );
  const unresolved = res.limitations?.find(
    (l) => l.reason_code === "imports_not_resolved",
  );
  assert.match(unresolved?.message ?? "", /left-pad-not-declared/);
});
