import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { assertNothingLeft, copyProject, realRun } from "./realrun.testutil.ts";
import { findingsOf, full, oneExecution } from "./suites.testutil.ts";

// Seam A tests with a real Docker daemon (spec 17, ticket 09; finding T12):
// the process of a Suite does no work for coverage after the runner ends, so
// `process-did-not-exit` is never caused by the tool, however much raw
// coverage the Suite wrote. The fast tests of the command are in
// coverage_wrapper.test.ts.

const existing = "tests.existing";
const coverage = "tests.coverage";
const warnings = "runtime.warnings";

// A test file that loads thousands of modules it writes itself into the
// temporary folder, so that the Suite's raw V8 coverage is several hundred
// megabytes while the project stays small. The modules are not part of the
// package, so the percentages are those of src/index.js alone. (c8 converts
// the raw coverage of files below the package only, so this checks that large
// raw data does not slow the process's end; the measurement of c8's own work
// after the runner is in the ticket's comment.)
const largeCoverageTest = `"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const modules = 8000;
const functions = 300;

describe("a lot of raw coverage", function () {
  it("loads generated modules", function () {
    this.timeout(0);
    // The names are split so that temp_folders.test.ts, which looks for the
    // test kit's folder functions in the sources of tests, does not read this
    // project's own code as a use of them.
    const dir = fs["mkdt" + "empSync"](path.join(os["tmp" + "dir"](), "generated-"));
    for (let i = 0; i < modules; i++) {
      let source = "";
      for (let f = 0; f < functions; f++) {
        source +=
          "function f" + f + "(a) { if (a > " + f + ") { return a * " + f +
          "; } else if (a < 0) { return -a; } return a + " + i + "; }\\n" +
          "exports.f" + f + " = f" + f + ";\\n";
      }
      source += "exports.f0(1);\\n";
      const file = path.join(dir, "m" + i + ".js");
      fs.writeFileSync(file, source);
      require(file);
    }
  });
});
`;

test("a project that exits cleanly with several hundred megabytes of raw coverage has no process-did-not-exit, and the percentages are the same as without the data", async (t) => {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(join(original, "test", "large.test.js"), largeCoverageTest);

  const r = await realRun(t, [
    "test",
    original,
    "--only",
    `${existing},${coverage},${warnings}`,
  ]);

  assert.equal(r.code, 0, r.stderr);
  const s = full(r);
  const suite = oneExecution(s, existing);
  assert.equal(suite.status, "completed", JSON.stringify(suite));
  assert.ok(
    suite.command.every((word) => !word.endsWith("/c8/bin/c8.js")),
    `the run is wrapped by c8: ${suite.command.join(" ")}`,
  );
  assert.deepEqual(
    findingsOf(s, warnings).map((f) => f.rule_id),
    [],
    "the tool's own step after the runner must not read as the project's open process",
  );
  assert.equal(oneExecution(s, coverage).status, "completed");
  // clean-mocha calls add() and not subtract(): the same percentages as the
  // run of clean-mocha without the generated modules.
  const functions = s.metrics.find(
    (m) => m.check_id === coverage && m.name === "functions",
  );
  assert.equal(functions?.value, 50);
  assertNothingLeft(r);
});
