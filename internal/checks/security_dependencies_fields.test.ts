// Spec 20, finding S2: the advisory severity and the dependency scope are
// closed fields of a Finding of security.dependencies. Redaction cannot
// rewrite them and the Benchmark scorer reads them, so the two Evidence items
// are for human readers only.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { parseLock } from "../lockfile/lockfile.ts";
import type { Finding } from "../resultset/types.ts";
import { writeTree } from "./checks.testutil.ts";
import { Input } from "./input.ts";
import { dependencyFinding } from "./security_dependencies.ts";
import { interpretOSV } from "./security_dependencies_osv.ts";

function advisoryFinding(
  t: TestContext,
  severity: string,
  scope: string,
  severityNote = "",
): Finding {
  const dir = writeTree(t, {
    "package.json": '{"name":"x"}',
    "package-lock.json": '{"lockfileVersion": 3, "packages": {"": {}}}',
  });
  const proj = discover(dir);
  const context = proj.contexts[1];
  assert.ok(context);
  const input = new Input({
    project: proj,
    context,
    originalPath: "/original",
    snapshotDir: dir,
  });
  return dependencyFinding(
    input,
    {
      package: "minimist",
      version: "1.2.5",
      ids: ["GHSA-xvch-5gv4-984h"],
      severity,
      severityNote,
      scope,
      fixed: "1.2.6",
      summary: "s",
      lockKey: "",
    },
    { path: "package-lock.json", produced: false, located: null },
    "2026-10-26T09:00:00Z",
  );
}

const cases: [string, string, string, string, string][] = [
  ["critical in production", "critical", "prod", "critical", "prod"],
  ["high in development", "high", "dev", "high", "dev"],
  ["moderate", "moderate", "prod", "moderate", "prod"],
  ["low", "low", "dev", "low", "dev"],
  ["a scope that is neither", "high", "", "high", "unknown"],
];
for (const [name, severity, scope, wantSeverity, wantScope] of cases) {
  test(`a Finding of security.dependencies carries both fields: ${name}`, (t) => {
    const f = advisoryFinding(t, severity, scope);
    assert.equal(f.advisory_severity, wantSeverity);
    assert.equal(f.dependency_scope, wantScope);
    // The Evidence items stay on the Finding for human readers.
    const kinds = Object.fromEntries(f.evidence.map((e) => [e.kind, e.text]));
    assert.equal(kinds.advisory_severity, severity);
    assert.equal(kinds.dependency_scope, scope);
  });
}

test("a severity word that the Check does not know is unknown, not a free-text moderate", (t) => {
  const f = advisoryFinding(t, "SEVERE-ISH", "prod");
  assert.equal(f.advisory_severity, "unknown");
});

test("a severity word renamed in the advisory data reaches the Finding as unknown", (t) => {
  // The advisory data calls the severity "URGENT", a word of no database the
  // Check knows: it reads no severity and says so in its note.
  const report = Buffer.from(
    '{"results":[{"packages":[{"package":{"name":"minimist","version":"1.2.5"},' +
      '"groups":[{"ids":["GHSA-xvch-5gv4-984h"]}],' +
      '"vulnerabilities":[{"id":"GHSA-xvch-5gv4-984h","database_specific":{"severity":"URGENT"}}]}]}]}',
  );
  const lock = parseLock(
    Buffer.from(
      '{"lockfileVersion": 3, "packages": {"": {"name": "x"}, ' +
        '"node_modules/minimist": {"version": "1.2.5", "resolved": "https://registry.npmjs.org/minimist/-/minimist-1.2.5.tgz"}}}',
    ),
  );
  const [a] = interpretOSV(report, lock);
  assert.ok(a);
  assert.match(a.severityNote, /states no severity/);
  const f = advisoryFinding(t, a.severity, a.scope, a.severityNote);
  assert.equal(f.advisory_severity, "unknown");
  assert.equal(f.dependency_scope, "prod");
});
