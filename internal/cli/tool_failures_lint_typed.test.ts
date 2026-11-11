import assert from "node:assert/strict";
import { test } from "node:test";

import { findingsOf, lintReport } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { artifactText, execution, killed } from "./tool_failures.testutil.ts";

// Seam A with the stand-in docker: each way ESLint or its toolset can fail in
// lint.typed. typed-js-handlers has no dependencies, so a Run with only
// lint.typed has nothing else to answer. The tests pin what `main` does today.
// A container answer replaces the default stdout of that container, so the
// exit-code case repeats the empty ESLint report.

test("lint.typed of a package with an install the tool does not support is unsupported with the install's reason code", async (t) => {
  const original = copyProject(t, "yarn-unsupported");

  const r = await standInRun(t, ["test", original, "--only", "lint.typed"]);

  const e = execution(r, "lint.typed");
  assert.equal(e.status, "unsupported");
  assert.equal(e.reason_code, "package_manager_unsupported");
  assert.equal(
    e.reason,
    "the package uses yarn (yarn.lock), and js-prueffactory supports only npm",
  );
  // No container ran ESLint, and the project is not blamed.
  assert.deepEqual(e.command, []);
  assert.deepEqual(findingsOf(lintReport(r), "lint.typed"), []);
  assert.equal(r.code, 2, r.stderr);
  assert.ok(
    !r.docker.lines().some((l) => l.includes("typedlint")),
    "a container ran ESLint",
  );
});

test("lint.typed without its toolset volume is an infrastructure error that carries Docker's text", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "lint.typed"], {
    calls: [
      {
        match: "volume create *jspf-toolset-*",
        exit: 1,
        stderr: "stand-in: no space left on device\n",
      },
    ],
  });

  const e = execution(r, "lint.typed");
  assert.equal(e.status, "infrastructure_error");
  assert.equal(e.reason_code, "toolset_unavailable");
  assert.equal(
    e.reason,
    "the toolset volume with ESLint, typescript-eslint and TypeScript 6 could not be prepared: docker volume create failed (exit 1): stand-in: no space left on device",
  );
  assert.deepEqual(findingsOf(lintReport(r), "lint.typed"), []);
  assert.equal(r.code, 2, r.stderr);
});

test("ESLint that the kernel killed for memory gives lint.typed a tool failure with the out-of-memory reason", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "lint.typed"], {
    containers: [{ match: { name: "typedlint-c-0002" }, ...killed }],
  });

  const e = execution(r, "lint.typed");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "eslint_failed");
  assert.equal(
    e.reason,
    "ESLint ran out of memory: Killed: stand-in out of memory",
  );
  assert.equal(e.tool?.exit_code, 137);
  assert.deepEqual(findingsOf(lintReport(r), "lint.typed"), []);
  assert.equal(e.gate, 0);
  assert.equal(r.code, 2, r.stderr);
});

test("ESLint that exits with a code above 1 gives lint.typed a tool failure with its exit code and stderr", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "lint.typed"], {
    containers: [
      {
        match: { name: "typedlint-c-0002" },
        exit: 2,
        stdout: "[]",
        stderr: "Oops! Something went wrong! (stand-in)\n",
      },
    ],
  });

  const e = execution(r, "lint.typed");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "eslint_failed");
  assert.equal(
    e.reason,
    "ESLint exited with 2: Oops! Something went wrong! (stand-in)",
  );
  assert.equal(e.tool?.exit_code, 2);
  assert.deepEqual(findingsOf(lintReport(r), "lint.typed"), []);
  assert.equal(r.code, 2, r.stderr);
});

test("ESLint output that is not its JSON gives lint.typed tool_output_unreadable and keeps the raw output as Evidence", async (t) => {
  const original = copyProject(t, "typed-js-handlers");

  const r = await standInRun(t, ["test", original, "--only", "lint.typed"], {
    containers: [
      {
        match: { name: "typedlint-c-0002" },
        stdout: "this is not the JSON that ESLint documents\n",
        stderr: "stand-in warning\n",
      },
    ],
  });

  const e = execution(r, "lint.typed");
  assert.equal(e.status, "tool_error");
  assert.equal(e.reason_code, "tool_output_unreadable");
  assert.match(e.reason ?? "", /^The output of ESLint could not be read: /);
  // A reading failure blames the tool, never the project.
  assert.deepEqual(findingsOf(lintReport(r), "lint.typed"), []);
  assert.equal(e.gate, 0);
  assert.equal(
    artifactText(r, e, "typedlint.stdout.txt"),
    "this is not the JSON that ESLint documents\n",
  );
  assert.equal(
    artifactText(r, e, "typedlint.stderr.txt"),
    "stand-in warning\n",
  );
  assert.equal(r.code, 2, r.stderr);
});
