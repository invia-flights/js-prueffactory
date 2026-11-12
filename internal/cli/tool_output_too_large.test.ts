import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { maxCapture } from "../docker/common.ts";
import { maxRawOutputBytes } from "../checks/tool_output.ts";
import { findingsOf, lintReport, oneExecution } from "./lint.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec "Survive hostile input", D7): a tool
// that prints more than the 32 MiB that the Docker wrapper keeps. The helper
// of quality.clones prints one JSON document; the stand-in makes it longer
// than the limit by a long string inside the document, so the part that is
// kept ends in the middle of the string.

const prefix = '{"version":"4.0.0","padding":"';
const suffix = '","groups":[]}';

/** document is a valid helper document of exactly `size` bytes. */
function document(size: number): Buffer {
  const fill = size - prefix.length - suffix.length;
  return Buffer.from(prefix + "x".repeat(fill) + suffix);
}

const clonesCmd = { cmd: "/jspf/clones.js" };

test("a tool that printed more than 32 MiB ends its Check tool_error with tool_output_too_large, keeps the start of the output and leaves the other Checks alone", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.clones", "--only", "syntax.parse"],
    { containers: [{ match: clonesCmd, stdout: document(maxCapture + 1024) }] },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "quality.clones");
  assert.equal(e.status, "tool_error", r.stderr);
  assert.equal(e.reason_code, "tool_output_too_large");
  assert.match(
    reasonOf(r, "quality.clones"),
    /^The output of jscpd could not be read: the tool printed more than 32 MiB\./,
  );
  assert.deepEqual(findingsOf(s, "quality.clones"), []);
  assert.equal(e.gate, 0);

  // The start of the output is kept, cut to the artifact cap.
  const kept = s.artifacts.filter((a) => a.check_id === "quality.clones");
  assert.deepEqual(kept.map((a) => a.path).sort(), [
    "artifacts/quality.clones/C-0001/clones.stderr.txt",
    "artifacts/quality.clones/C-0001/clones.stdout.txt",
  ]);
  const out = readFileSync(
    join(r.reportDir, "artifacts/quality.clones/C-0001/clones.stdout.txt"),
  );
  assert.ok(out.length <= maxRawOutputBytes + 4096, String(out.length));
  assert.ok(out.toString().startsWith(prefix), out.toString().slice(0, 80));

  // The other Check is untouched, and the Run is incomplete without a Gate.
  assert.equal(oneExecution(s, "syntax.parse").status, "completed");
  assert.equal(r.code, 2, r.stderr);
});

test("output of exactly 32 MiB is parsed as before", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.clones"],
    {
      containers: [{ match: clonesCmd, stdout: document(maxCapture) }],
    },
  );

  const e = oneExecution(lintReport(r), "quality.clones");
  assert.equal(e.status, "completed", `${reasonOf(r, "quality.clones")}`);
  assert.equal(e.reason_code, null);
});

test("output of 32 MiB and one byte is too large even when what was kept is a whole document", async (t) => {
  const original = copyProject(t, "clean-mocha");
  // The document ends at the limit; the byte after it is white space that
  // the wrapper dropped. What the Check can see parses, and still it is not
  // all that the tool printed.
  const out = Buffer.concat([document(maxCapture), Buffer.from("\n")]);

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.clones"],
    {
      containers: [{ match: clonesCmd, stdout: out }],
    },
  );

  const e = oneExecution(lintReport(r), "quality.clones");
  assert.equal(e.status, "tool_error", r.stderr);
  assert.equal(e.reason_code, "tool_output_too_large");
});

test("a stderr beyond 32 MiB does not make a Check that reads only stdout too large", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "quality.clones"],
    {
      containers: [
        {
          match: clonesCmd,
          stdout: document(1024),
          stderr: Buffer.alloc(maxCapture + 1024, "e"),
        },
      ],
    },
  );

  const e = oneExecution(lintReport(r), "quality.clones");
  assert.equal(e.status, "completed", `${reasonOf(r, "quality.clones")}`);
  assert.equal(e.reason_code, null);
});

// Files that the Run reads out of a volume with `cat` are captured output too.

/** bigFile is the start of a file of more than the limit: it is cut at the limit. */
function bigFile(head: string): Buffer {
  return Buffer.concat([
    Buffer.from(head),
    Buffer.alloc(maxCapture + 1024, "x"),
  ]);
}

// What the probe of the suite's test files answers; the install ends with it.
const probeAnswer =
  '@@JSPF-PROBE@@{"ok":true,"noFiles":false,"spec":["/work/test/add.test.js"],"file":[],"require":[],"import":[]}\n';

test("the manifest of the installed Mocha that is larger than 32 MiB is a tool problem of tests.existing, not a missing runner and no Gate", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {
      containers: [
        {
          match: { cmd: "cat /work/node_modules/mocha/package.json" },
          stdout: bigFile('{"version":"11.0.0","padding":"'),
        },
      ],
    },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "tests.existing");
  assert.equal(e.status, "tool_error", r.stderr);
  assert.equal(e.reason_code, "tool_output_too_large");
  assert.match(
    reasonOf(r, "tests.existing"),
    /the tool printed more than 32 MiB/,
  );
  assert.equal(e.gate, 0);
  assert.deepEqual(findingsOf(s, "tests.existing"), []);
  assert.equal(r.code, 2, r.stderr);
});

test("a package-lock.json that npm install wrote and that is larger than 32 MiB is not kept and not scanned, and the Report says so", async (t) => {
  const original = copyProject(t, "no-lockfile");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        {
          match: { cmd: "cat /work/package-lock.json" },
          stdout: bigFile('{"name":"no-lockfile","lockfileVersion":3,"pad":"'),
        },
        { match: { cmd: "mocha-probe.js" }, stdout: probeAnswer },
      ],
    },
  );

  const s = lintReport(r);
  const e = oneExecution(s, "package.install");
  assert.equal(e.status, "completed", r.stderr);
  const l = s.limitations.find(
    (x) => x.reason_code === "lockfile_not_produced",
  );
  assert.ok(l, JSON.stringify(s.limitations));
  assert.match(l.message, /larger than the Docker wrapper keeps \(32 MiB\)/);
  assert.equal(
    s.artifacts.some((a) => a.path.endsWith("package-lock.json")),
    false,
    "a cut lockfile is not an artifact",
  );
});

test("a Mocha probe that printed more than 32 MiB is a Limitation of the test files, not a probe that answered", async (t) => {
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.install"],
    {
      containers: [
        { match: { cmd: "mocha-probe.js" }, stdout: bigFile(probeAnswer) },
      ],
    },
  );

  const s = lintReport(r);
  const l = s.limitations.find(
    (x) => x.reason_code === "test_files_not_resolved",
  );
  assert.ok(l, JSON.stringify(s.limitations));
  assert.match(l.message, /the tool printed more than 32 MiB/);
});
