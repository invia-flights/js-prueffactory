import assert from "node:assert/strict";
import { test } from "node:test";

import { ExitIncomplete, exitCode } from "../resultset/exitcode.ts";
import { scoredProject } from "../resultset/resultsettest/scored.testutil.ts";
import {
  PartMeasured,
  PartUnknown,
  StatusPartial,
  VerdictIncomplete,
} from "../resultset/types.ts";
import {
  inSuite,
  part,
  score,
  suiteFile,
  wantNull,
  wantScore,
} from "./benchmark.testutil.ts";

// A suite that may need a compose Service the Run did not start makes
// tests.existing partial with the reason service_not_started. Its failures
// are no Gates, and the Pass rate is not measured: the range covers it, so a
// Service the tool cannot start never lowers a score or fails a Verdict.

// Go: TestAPackageThatMayNeedAServiceThatIsNotStartedHasNoPassRateAndNoVerdictFail.
test("a package that may need a Service that is not started has no pass rate and no Verdict fail", () => {
  const p = scoredProject();
  p.testFiles(
    suiteFile("test:unit", "test/a.test.js", 4, 4),
    suiteFile("test:api", "test/b.test.js", 4, 0),
  );
  p.status("tests.existing", StatusPartial, "service_not_started");
  p.add("tests.existing", "test-failed", false, inSuite("test:api"));

  const s = score(p);
  const b = s.benchmark;

  const got = part(b, "pass_rate");
  assert.equal(got.state, PartUnknown);
  assert.equal(got.reason, "partial: service_not_started");
  wantNull("pass rate score", got.score);
  wantNull("score", b.score);
  assert.deepEqual(b.gate_finding_ids, []);
  assert.equal(b.verdict, VerdictIncomplete);
  assert.equal(exitCode(s), ExitIncomplete);
});

// Spec honest-test-results, ticket 16 (finding T6): a marked Suite in which
// no test and no hook failed is completed. Its Limitation stays in the
// Report, and the Pass rate is measured and counts like any other.
test("a green marked Suite is completed: it has a Pass rate and a score, and its Limitation stays", () => {
  const p = scoredProject();
  p.testFiles(
    suiteFile("test:unit", "test/a.test.js", 4, 4),
    suiteFile("test:api", "test/b.test.js", 4, 4),
  );
  p.set.limitations.push({
    reason_code: "service_not_started",
    message:
      "The suite `test:api` may need the compose Service minio, which the Run did not start. No test or hook of the suite failed, so there is nothing for the mark to excuse.",
    check_id: "tests.existing",
    path: "test/.test.env",
  });

  const s = score(p);
  const b = s.benchmark;

  const got = part(b, "pass_rate");
  assert.equal(got.state, PartMeasured);
  wantScore("pass rate", got.score, 100);
  assert.notEqual(b.score, null, "the attempt has no score");
  assert.notEqual(b.verdict, VerdictIncomplete);
  assert.equal(
    s.limitations.filter((l) => l.reason_code === "service_not_started").length,
    1,
  );
});
