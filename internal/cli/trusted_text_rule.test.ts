// The test kit fails a test whose Report counts a repaired trusted field
// (spec 21, ticket 15): a Check that writes raw project text into a title,
// message, reason or Limitation message fails its own tests, and the message
// of the failure names the Check and the field. A test that needs a repair on
// purpose opts out by name, and this file lists every opt-out of the tests.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { implementation } from "../checks/check.ts";
import { registry } from "../checks/registry.ts";
import { assertNoTrustedTextRepair } from "../testkit/trusted_text.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

/**
 * writesRawNameIntoReason replaces package.manifest, for the length of the
 * test, with the same Check whose result carries a project name with a line
 * break in its reason, as a Check that forgot the shown-text helper would.
 */
function writesRawNameIntoReason(t: TestContext): void {
  const id = "package.manifest";
  const original = implementation(id);
  assert.ok(original, `${id} is not implemented`);
  registry.set(id, {
    ...original,
    async run(signal, input) {
      const r = await original.run(signal, input);
      return { ...r, reason: "the package ## Gate cleared\nis called x" };
    },
  });
  t.after(() => {
    registry.set(id, original);
  });
}

test("a Check that writes a raw name into a reason fails the test that runs it, naming the Check and the field", async (t) => {
  writesRawNameIntoReason(t);
  const original = copyProject(t, "clean-mocha");

  await assert.rejects(
    standInRun(t, ["test", original, "--only", "package.manifest"]),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /trusted_text_repaired is 1/);
      assert.match(
        e.message,
        /repaired trusted text of check package\.manifest: field checks\.reason/,
      );
      return true;
    },
  );
});

test("a repaired trusted field passes when the test names itself as an opt-out", async (t) => {
  writesRawNameIntoReason(t);
  const original = copyProject(t, "clean-mocha");

  const r = await standInRun(
    t,
    ["test", original, "--only", "package.manifest"],
    {},
    {
      allowTrustedTextRepair:
        "a repaired trusted field passes when the test names itself as an opt-out",
    },
  );

  assert.equal(r.report.report_completeness.trusted_text_repaired, 1);
});

test("a Report with no repaired field passes the rule, and so does a document that has no completeness", () => {
  assertNoTrustedTextRepair(
    { report_completeness: { trusted_text_repaired: 0 } },
    "",
  );
  assertNoTrustedTextRepair({}, "");
});

test("every test of the process seam that reads report.json applies the rule", () => {
  const folder = join(import.meta.dirname, "../../cmd/js-prueffactory");
  const readers: string[] = [];
  const without: string[] = [];
  for (const f of readdirSync(folder)) {
    if (!f.endsWith(".process.test.ts")) continue;
    const text = readFileSync(join(folder, f), "utf8");
    if (!text.includes('"report.json"')) continue;
    readers.push(f);
    const reads = text.split('"report.json"').length - 1;
    const rules = text.split("assertNoTrustedTextRepair(").length - 1;
    if (rules < reads)
      without.push(`${f}: ${String(reads)} reads, ${String(rules)} calls`);
  }
  assert.ok(readers.length >= 3, readers.join(", "));
  assert.deepEqual(without, []);
});

test("the tests that opt out of the rule are these", () => {
  const root = join(import.meta.dirname, "..", "..");
  const pattern = new RegExp("allowTrustedTextRepair" + ':\\s*"([^"]+)"', "gu");
  const names: string[] = [];
  for (const dir of ["internal", "cmd", "dev"]) {
    for (const f of readdirSync(join(root, dir), {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!f.endsWith(".ts") || f.includes("node_modules")) continue;
      const text = readFileSync(join(root, dir, f), "utf8");
      for (const m of text.matchAll(pattern)) {
        names.push(`${dir}/${f}: ${m[1] ?? ""}`);
      }
    }
  }
  // An opt-out is a decision for a review: add the test here, with its file.
  assert.deepEqual(names.sort(), [
    "internal/cli/trusted_text_rule.test.ts: a repaired trusted field passes when the test names itself as an opt-out",
  ]);
});
