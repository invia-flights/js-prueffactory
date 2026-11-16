import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listChecksJSON, projectWith } from "./listchecks.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { reasonOf, standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 22, review of part B, redact then
// cut): a refused step of the test script is quoted in the reason of
// tests.existing. A secret of the project that holds a space and that sits
// where the quote is shortened must be in no file of the Report folder, not
// even in part. Every planted value is invented.

const secret =
  "sk_prod_alpha8f3c bravo-91d2 charlie-77e0 delta-52ab echo-10cd foxtrot-3e9f";

const longStep = `deploy ${"--label=release-candidate-for-the-nightly-build ".repeat(8)}--done`;

test("a long refused step is shortened in the reason of tests.existing and of list-checks", async (t) => {
  const files = {
    "package.json": JSON.stringify({
      name: "demo",
      private: true,
      scripts: { test: `mocha && ${longStep}` },
    }),
  };
  const dir = projectWith(t, files);

  const l = await listChecksJSON(t, dir, "--format", "json");
  const listed = l.contexts.find((c) => c.tests !== null)?.tests?.unsupported;
  const r = await standInRun(t, ["test", dir, "--only", "tests.existing"]);

  for (const reason of [listed?.reason ?? "", reasonOf(r, "tests.existing")]) {
    const span = /`deploy [^`]*`/.exec(reason)?.[0] ?? "";
    assert.ok(span.endsWith("...`"), reason);
    assert.ok(Buffer.byteLength(span) <= 200, reason);
    assert.ok(!reason.includes("(cut)"), reason);
    assert.ok(reason.includes("js-prueffactory runs only"), reason);
  }
});

test("a secret with spaces inside a refused step is in no file of the report folder, not even in part", async (t) => {
  const original = copyProject(t, "clean-mocha");
  writeFileSync(
    join(original, ".env"),
    `GREETING=hello\nDEPLOY_SECRET="${secret}"\n`,
  );
  const pad = "--label=release-candidate-for-the-nightly-build ".repeat(3);
  const pkg = JSON.parse(
    readFileSync(join(original, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  pkg.scripts.test = `mocha && deploy ${pad}${secret} --done`;
  writeFileSync(join(original, "package.json"), JSON.stringify(pkg));

  const r = await standInRun(t, ["test", original, "--only", "tests.existing"]);

  assert.ok(r.reportDir, r.stderr);
  assert.match(reasonOf(r, "tests.existing"), /deploy/, "the step is named");
  const pieces = ["sk_prod_alpha", "bravo-91d2", "charlie-77e0", "delta-52ab"];
  let files = 0;
  for (const f of readdirSync(r.reportDir, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!statSync(join(r.reportDir, f)).isFile()) continue;
    files++;
    const data = readFileSync(join(r.reportDir, f), "latin1");
    for (const piece of pieces) {
      assert.ok(!data.includes(piece), `${f} holds ${piece}`);
    }
  }
  assert.ok(files >= 2);
  r.docker.assertNothingLeft();
});
