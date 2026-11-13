// modules.cycles: js/depcruise.js executed on the host with the toolset's
// dependency-cruiser at the pinned version and the Check's own rule file
// (config/depcruise.json), no Docker. The answer goes through the reader the
// Run uses and the Check's interpretation. Needs `npm run test:toolset`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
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
import {
  selfImportCruiseOutput,
  selfImportPackage,
} from "./self_import.testutil.ts";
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
  assert.equal(
    out.unreadable,
    "",
    "the real report has the shape the helper checks",
  );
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

// A module that imports itself (spec gates-only-for-real-defects, ticket 15,
// finding Q2): the pinned cruiser reports a cycle of one member for the
// CommonJS, the ES module and the folder-index form, the stored fixture is
// what it prints today, and the Check's reader returns one Finding for each
// module and the Finding of the ring of two.
test("the helper reports a module that imports itself in three forms and the real reader returns one Finding for each", async (t) => {
  const input = typesInput(t, selfImportPackage());
  const [targets, held] = cruiseTargets(input.context);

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
  assert.deepEqual(
    JSON.parse(answer.stdout.toString("utf8")),
    JSON.parse(selfImportCruiseOutput()),
    "the fixture of depcruise-<version>-self-import.json is what the pinned cruiser prints",
  );
  const out = parseCruiseResult(answer.stdout);
  assert.deepEqual(
    out.violations.map((v) => v.cycle.length).sort(),
    [1, 1, 1, 2],
  );

  const res = interpretCycles(
    input,
    out,
    held,
    await cyclesEntryPoints(new AbortController().signal, input, targets),
  );
  assert.equal(res.status, "completed", res.reason);
  const alone = (res.findings ?? []).filter((f) => f.locations.length === 1);
  assert.deepEqual(
    alone.map((f) => [f.rule_id, f.locations[0]?.path, f.message]),
    [
      ["circular-import", "src/esm.mjs", "The module imports itself."],
      ["circular-import", "src/lib/index.js", "The module imports itself."],
      ["circular-import", "src/service.js", "The module imports itself."],
    ],
  );
  assert.equal(res.findings?.length, 4, "and the ring of two modules");
});

test(
  "the helper cruises 25,000 files whose names together are longer than a command line can be",
  { timeout: 300_000 },
  (t) => {
    // Two folders with long names and a long file name: about 300 bytes per
    // path, 7.5 MB for the list, more than any system accepts as arguments.
    const folder = join("a".repeat(110), "b".repeat(110));
    const names: string[] = [];
    const root = tempDir(t, "jspf-cruise-");
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      '{"name":"many-files","version":"1.0.0"}\n',
    );
    for (let i = 0; i < 25_000; i++) {
      const rel = join(
        folder,
        `f${String(i).padStart(5, "0")}${"c".repeat(70)}.js`,
      );
      writeFileSync(join(root, rel), `module.exports = ${String(i)};\n`);
      names.push(rel);
    }
    // The names do not fit on the command line of this system, which is what
    // makes the test say something.
    const probe = spawnSync(
      process.execPath,
      ["-e", "0", "--", ...names.map((n) => "./" + n)],
      { cwd: root },
    );
    assert.equal(
      (probe.error as NodeJS.ErrnoException | undefined)?.code,
      "E2BIG",
      "the names are too short to pass the limit of this system",
    );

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
        root,
        files: names,
      }),
    );
    assert.equal(answer.status, 0, answer.stderr);
    const out = parseCruiseResult(answer.stdout);

    assert.equal(out.error, "");
    assert.equal(out.total_cruised, 25_000);
    assert.deepEqual(out.violations, []);
  },
);
