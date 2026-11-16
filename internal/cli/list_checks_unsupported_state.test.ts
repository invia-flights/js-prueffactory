// Seam A: list-checks shows `unsupported` as a state of its own (spec 25,
// ticket 20, finding G14). A Check the Run cannot support is not `applicable`
// with a reason that starts with `unsupported:`: its state is `unsupported`
// and the reason is the Run's own words.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import type { ListJSON } from "./listchecks.testutil.ts";
import { noDocker } from "../testkit/no_docker.testutil.ts";
import { call } from "./cli.testutil.ts";
import { listChecksJSON, testdataProject } from "./listchecks.testutil.ts";

/** states are the words list-checks uses for the state of a Check in a Context. */
const states = [
  "applicable",
  "not_applicable",
  "unknown",
  "unsupported",
  "tool_error",
];

/** stateWords are the names of a state or a status that no reason may start with. */
const stateWords = [
  ...states,
  "not applicable",
  "blocked",
  "started",
  "not started",
  "completed",
];

test("a package manager that is not supported shows tests.existing as unsupported, with no prefix on the reason", async (t) => {
  const dir = testdataProject("npm-run-chain-unsupported");

  const l = await listChecksJSON(t, dir, "--format", "json");
  const a = l.checks
    .find((c) => c.id === "tests.existing")
    ?.applicability.find((x) => x.path === "packages/or-chain");
  assert.ok(a, "tests.existing has no entry for packages/or-chain");
  assert.equal(a.applicability, "unsupported");
  assert.equal(a.status, "unsupported");
  assert.equal(a.reason_code, "test_command_unsupported");
  assert.ok(
    a.reason.startsWith("the test script `npm run test:unit"),
    a.reason,
  );

  const md = await call(noDocker(t), "list-checks", dir);
  assert.equal(md.code, 0, md.stderr);
  const row = md.stdout
    .split("\n")
    .find((x) => x.startsWith("| `tests.existing`"));
  assert.ok(row !== undefined, "no row for tests.existing");
  assert.ok(
    row.includes(
      "package `packages/or-chain` (C-0005): unsupported - the test script",
    ),
    row,
  );
  assert.ok(!row.includes("applicable - unsupported"), row);
  assert.ok(!row.includes("unsupported: "), row);
});

test("the states of list-checks are one fixed list, in every Applicability of the JSON", async (t) => {
  const seen = new Set<string>();
  for (const name of [
    "npm-run-chain-unsupported",
    "needs-build",
    "clean-mocha",
  ]) {
    const l = await listChecksJSON(
      t,
      testdataProject(name),
      "--format",
      "json",
    );
    for (const c of l.checks) {
      for (const a of c.applicability) {
        assert.ok(states.includes(a.applicability), a.applicability);
        seen.add(a.applicability);
        // `status` is "unsupported" exactly when the state is.
        assert.equal(
          a.status === "unsupported",
          a.applicability === "unsupported",
          `${c.id} in ${a.context_id}`,
        );
      }
    }
  }
  assert.ok(seen.has("unsupported"), "no test project showed unsupported");
  assert.ok(seen.has("applicable"));
  assert.ok(seen.has("not_applicable"));
});

test("the summary line counts the unsupported Checks on their own", async (t) => {
  const dir = testdataProject("npm-run-chain-unsupported");
  const l = await listChecksJSON(t, dir, "--format", "json");
  const count = (state: string): number =>
    l.checks
      .flatMap((c) => c.applicability)
      .filter((a) => a.applicability === state).length;
  assert.ok(count("unsupported") > 0);

  const md = await call(noDocker(t), "list-checks", dir);
  assert.equal(md.code, 0, md.stderr);
  const lines = md.stdout.split("\n").filter((x) => x.startsWith("Summary: "));
  assert.equal(lines.length, 1, lines.join("\n"));
  const checks = l.checks.length;
  const implemented = l.checks.filter((c) => c.status === "implemented").length;
  assert.equal(
    lines[0],
    `Summary: ${String(checks)} Checks, ${String(implemented)} implemented. Per Context: ${String(count("applicable"))} applicable, ${String(count("not_applicable"))} not applicable, ${String(count("unsupported"))} unsupported, ${String(count("unknown"))} unknown, ${String(count("tool_error"))} tool error.`,
  );
});

test("a project with nothing unsupported has a summary with 0 unsupported", async (t) => {
  const md = await call(
    noDocker(t),
    "list-checks",
    testdataProject("clean-mocha"),
  );
  assert.equal(md.code, 0, md.stderr);
  assert.match(md.stdout, /^Summary: .* 0 unsupported, /m);
});

/** shownReasons are the reasons that list-checks puts in a listing, with where each is. */
function shownReasons(l: ListJSON): [string, string][] {
  const out: [string, string][] = [];
  for (const c of l.checks) {
    for (const a of c.applicability) {
      out.push([`${c.id} in ${a.context_id}`, a.reason]);
    }
  }
  for (const c of l.contexts) {
    out.push([`node of ${c.id}`, c.node_unsupported]);
    out.push([`tests of ${c.id}`, c.tests?.unsupported?.reason ?? ""]);
    for (const s of c.tests?.suites ?? []) {
      out.push([`blocked suite of ${c.id}`, s.blocked?.reason ?? ""]);
    }
    for (const x of c.limitations) {
      out.push([`limitation of ${c.id}`, x.message]);
    }
  }
  for (const s of l.services) {
    out.push([`service ${s.name}`, s.reason]);
  }
  for (const p of l.compose_problems) {
    out.push([`compose file ${p.path}`, p.error]);
  }
  return out;
}

test(
  "no reason in the list-checks of a test project starts with the name of a state",
  { timeout: 300_000 },
  async (t) => {
    const projects = readdirSync(
      resolve(import.meta.dirname, "..", "..", "testdata", "projects"),
      { withFileTypes: true },
    )
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    assert.ok(projects.length > 50, "the walk found few test projects");

    const offenders: string[] = [];
    let reasons = 0;
    const walk = async (name: string): Promise<void> => {
      const l = await listChecksJSON(
        t,
        testdataProject(name),
        "--format",
        "json",
      );
      for (const [where, reason] of shownReasons(l)) {
        if (reason === "") {
          continue;
        }
        reasons++;
        const lower = reason.toLowerCase();
        for (const w of stateWords) {
          if (lower.startsWith(w + ":") || lower.startsWith(w + " - ")) {
            offenders.push(`${name}, ${where}: ${reason}`);
          }
        }
      }
    };
    for (let i = 0; i < projects.length; i += 6) {
      await Promise.all(projects.slice(i, i + 6).map(walk));
    }
    assert.ok(reasons > 500, `the walk saw only ${String(reasons)} reasons`);
    assert.deepEqual(offenders, []);
  },
);
