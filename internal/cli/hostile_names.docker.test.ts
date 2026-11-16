// Seam A with a Docker daemon, on the project hostile-names (spec 21, ticket
// 15): the Checks that need their tools (ShellCheck, hadolint, actionlint,
// zizmor, gitleaks and the helpers that read the project) keep the rules of
// hostile_names.test.ts. The marker sentence is in no title, message, reason
// or Limitation message, each is one line, and no trusted field needed the
// repair of the engine. The marker is in the Report only where project text
// belongs.
//
// The project is not installed (its lockfile is made up), so the Checks that
// need the dependencies are left out.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertMarkerInNoTrustedField,
  assertMarkerOnlyWhereItBelongs,
  marker,
  projectCopy,
  rawOf,
} from "./hostile_names.testutil.ts";
import { assertNothingLeft, realRun } from "./realrun.testutil.ts";

test(
  "the tool Checks on hostile-names keep the marker out of every trusted field and in Evidence, paths and titles only",
  { timeout: 900_000 },
  async (t) => {
    const dir = projectCopy(t);

    const r = await realRun(t, [
      "test",
      dir,
      "--only",
      [
        "artifacts.structured",
        "package.manifest",
        "repository",
        "security.secrets",
        "syntax.parse",
        "quality.size",
        "quality.suppressions",
      ].join(","),
    ]);

    const raw = rawOf(r.reportDir, r.stderr);
    assert.ok(raw.findings.length > 0, r.stderr);
    assertMarkerInNoTrustedField(raw, r.stderr);
    assertMarkerOnlyWhereItBelongs(raw);
    assert.ok(
      raw.findings.some((f) => f.evidence.some((e) => e.text.includes(marker))),
      "no Evidence holds the marker",
    );
    assertNothingLeft(r);
  },
);
