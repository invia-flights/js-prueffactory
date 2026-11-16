// Seam A: list-checks shows the status that a Run decides before any container
// starts (spec 22, finding G12). The first test is the case that was reported,
// the second one walks every test project and compares the two.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { call } from "./cli.testutil.ts";
import {
  listChecksJSON,
  noDockerEnv,
  testdataProject,
} from "./listchecks.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

/** ReportedCheck is the part of a Check's execution in report.json that this file compares. */
interface ReportedCheck {
  check_id: string;
  context_id: string;
  applicability: string;
  status: string;
  reason_code: string | null;
  reason: string | null;
}

function reportedChecks(r: StandInRun): ReportedCheck[] {
  const doc = JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as { checks: ReportedCheck[] };
  return doc.checks;
}

test("a package that needs a build step is unsupported in list-checks, as the Run reports it", async (t) => {
  const dir = testdataProject("needs-build");

  const listed = await listChecksJSON(t, dir, "--format", "json");
  const row = listed.checks.find((c) => c.id === "syntax.parse");
  const a = row?.applicability.find((x) => x.kind === "package");
  assert.ok(a, "syntax.parse has no applicability for the package");
  assert.equal(a.applicability, "unsupported");
  assert.equal(a.status, "unsupported");
  assert.equal(a.reason_code, "build_step_required");
  assert.ok(a.reason.includes(".babelrc"), a.reason);

  const run = await standInRun(t, ["test", dir]);
  const ran = reportedChecks(run).find(
    (c) => c.check_id === "syntax.parse" && c.context_id === a.context_id,
  );
  assert.equal(ran?.status, "unsupported");
  assert.equal(ran.reason_code, a.reason_code);
  assert.equal(ran.reason, a.reason);

  // The Markdown table says the same.
  const md = await call(noDockerEnv(t), "list-checks", dir);
  assert.equal(md.code, 0, md.stderr);
  const line = md.stdout
    .split("\n")
    .find((l) => l.startsWith("| `syntax.parse`"));
  assert.ok(line !== undefined, "no row for syntax.parse");
  assert.ok(line.includes("unsupported"), line);
  assert.ok(line.includes(".babelrc"), line);
});

// Statuses that a Run decides only while its containers run. They are not
// known before a container starts, so list-checks cannot show them and the
// walk does not hold them against it: the Check ends unsupported with
// `no_lockfile` when the package has no lockfile and the install it waited for
// produced none, and what the install produces is known after it ran.
const knownAfterTheInstall = new Set([
  "deps.deprecated",
  "deps.outdated",
  "sbom.generate",
  "security.dependencies",
]);

test(
  "list-checks and a Run give every test project the same unsupported statuses",
  { timeout: 600_000 },
  async (t) => {
    const projects = readdirSync(
      resolve(import.meta.dirname, "..", "..", "testdata", "projects"),
      { withFileTypes: true },
    )
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    assert.ok(projects.length > 50, "the walk found few test projects");

    const differences: string[] = [];
    let compared = 0;
    const walk = async (name: string): Promise<void> => {
      const dir = testdataProject(name);
      const l = await call(
        noDockerEnv(t),
        "list-checks",
        "--format",
        "json",
        dir,
      );
      assert.equal(l.code, 0, `${name}: list-checks ${l.stderr}`);
      const listed = JSON.parse(l.stdout) as Awaited<
        ReturnType<typeof listChecksJSON>
      >;
      const run = await standInRun(t, ["test", dir]);
      assert.ok(run.reportDir !== "", `${name}: the Run wrote no Report`);
      const ran = reportedChecks(run);
      for (const c of listed.checks) {
        for (const a of c.applicability) {
          const where = `${name}, ${c.id} in ${a.context_id}`;
          const r = ran.find(
            (x) => x.check_id === c.id && x.context_id === a.context_id,
          );
          if (r === undefined) {
            differences.push(`${where}: the Run reports no such execution`);
            continue;
          }
          compared++;
          if (a.status === "unsupported") {
            if (
              r.status !== "unsupported" ||
              r.reason_code !== a.reason_code ||
              r.reason !== a.reason
            ) {
              differences.push(
                `${where}: list-checks says unsupported (${a.reason_code}), the Run says ${r.status} (${String(r.reason_code)})`,
              );
            }
          } else if (r.status === "unsupported") {
            if (!(
              knownAfterTheInstall.has(c.id) && r.reason_code === "no_lockfile"
            )) {
              differences.push(
                `${where}: the Run says unsupported (${String(r.reason_code)}), list-checks says nothing`,
              );
            }
          }
        }
      }
    };
    // Six at a time: a Run against the stand-in is mostly waiting.
    for (let i = 0; i < projects.length; i += 6) {
      await Promise.all(projects.slice(i, i + 6).map(walk));
    }

    assert.ok(compared > 1000, `the walk compared only ${String(compared)}`);
    assert.deepEqual(differences, []);
  },
);
