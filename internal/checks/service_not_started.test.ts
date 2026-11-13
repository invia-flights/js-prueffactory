// A suite whose tests need a compose Service the Run did not start is
// marked, not blamed on the project (Go: service_not_started_test.go): its
// failures are not Gates, they carry a note, the Gaps say why, and the Pass
// rate is not measured (tests.existing is partial). A marked suite in which
// no test and no hook failed is completed instead (spec honest-test-results,
// ticket 16). A suite is marked by a
// static reference in env files or Test code, or by a failing test whose
// Evidence shows a lookup or connection error for the Service's name. The
// Findings of the Checks that read a marked suite's runs (tests.flaky,
// runtime.unhandled-rejections, runtime.warnings) carry the note too.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import {
  type ComposeService,
  discover,
  type InitService,
} from "../discovery/discovery.ts";
import {
  ConfidenceConfirmed,
  ConfidenceSuspected,
  type Finding,
  type Limitation,
  SeverityNote,
  SeverityWarning,
  StatusCompleted,
  StatusPartial,
} from "../resultset/types.ts";
import { newFinding } from "../resultset/zero.ts";
import { writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { runtimeUnhandledRejectionsID } from "./runtime_unhandled_rejections.ts";
import { runtimeWarningsID } from "./runtime_warnings.ts";
import {
  hostErrorFor,
  noteServicesNotStarted,
  serviceNotStarted,
} from "./service_not_started.ts";
import { Shared } from "./shared.ts";
import {
  endOfSuite,
  foundAdd,
  foundSub,
  limitationsOfCode,
  runTestsExisting,
  mochaNative,
  passedAdd,
  passedSub,
  results,
  selectionWithout,
  stubSuite,
  stubSuites,
  suiteInput,
  twoSuiteInput,
} from "./test_report.testutil.ts";
import { parseTestEvents } from "./test_events.ts";
import { testsFlakyID } from "./tests_flaky.ts";
import {
  crashedRun,
  failedAdd,
  flakyFindings,
  metricValue,
  rejectedAdd,
  ruleOf,
  runCheck,
  stubRuns,
  threeRuns,
} from "./tests_flaky.testutil.ts";

const minioCompose = `services:
  redis:
    image: valkey/valkey:8.1-alpine
  minio:
    image: quay.io/minio/minio:latest
`;

const failedLookup = `{"ev":"result","id":2,"outcome":"failed","duration":5,"err":{"name":"Error","message":"getaddrinfo EAI_AGAIN minio","stack":"Error: getaddrinfo EAI_AGAIN minio\\n    at GetAddrInfoReqWrap.onlookup [as oncomplete] (node:dns:120:26)"}}`;
const failedOther = `{"ev":"result","id":2,"outcome":"failed","duration":5,"err":{"name":"AssertionError","message":"5 !== 6","stack":"AssertionError: 5 !== 6\\n    at Context.<anonymous> (/work/test/add.test.js:9:12)"}}`;

/**
 * serviceInput is a package with a compose file whose minio entry is not
 * started, and the given further files.
 */
function serviceInput(t: TestContext, files: Record<string, string>): Input {
  const input = suiteInput(t, { ...files, "docker-compose.yml": minioCompose });
  input.shared = new Shared();
  return input;
}

/**
 * suiteRunOf is the result a suite run gives for the events: test cases,
 * Findings and counts, as launchSuite builds them.
 */
function suiteRunOf(input: Input, ...events: string[]): Result {
  const r = results(input, mochaNative, ...events);
  return {
    status: StatusCompleted,
    findings: r.findings,
    testCases: r.testCases,
    inventory: {
      tests: [r.inventory],
      test_suites: [],
      test_files: r.files,
      suppressions: [],
      file_hashes: [],
      size: [],
      moved_test_files: [],
    },
  };
}

const minio: ComposeService = {
  name: "minio",
  file: "docker-compose.yml",
  declared: "quay.io/minio/minio",
  family: "",
  notStarted: {
    code: "unknown_image",
    reason: "the image belongs to no known test Service family",
  },
  env: null,
  unresolved: [],
  versionDiffers: false,
  definedIn: "docker-compose.yml",
  decidedBy: "docker-compose.yml",
  alsoDefinedIn: [],
  build: false,
  buildContext: null,
  commandFile: "",
  entrypointFile: "",
  command: null,
  entrypoint: null,
  dependsOn: [],
  waitsForCompletion: [],
};

test("a failure in a suite that refers to a Service that is not started is no Gate", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "PORT=1\nHOST=http://minio:9000/x\n",
  });
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  const f = res.findings[0];
  assert.equal(f?.gate, false);
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.ok(f.message.includes("minio"));
  assert.ok(f.message.includes("not start"));
  assert.deepEqual(f.limitations, ["service_not_started"]);
  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
  assert.ok(res.reason?.includes("minio"));
  const got = limitationsOfCode(res, "service_not_started");
  assert.equal(got.length, 1);
  const l = got[0];
  assert.equal(l?.path, "test/.test.env");
  assert.equal(l.check_id, "tests.existing");
  for (const want of [
    "minio",
    "line 2",
    "scripts.test",
    "heuristic",
    "only official Docker Hub images are started",
  ]) {
    assert.ok(l.message.includes(want), `${l.message} lacks ${want}`);
  }
});

// Spec honest-test-results, ticket 16 (finding T6): a mark excuses failures,
// and with no failure there is nothing to excuse. The suite stays completed,
// has its Pass rate, and the Limitation says that nothing failed.
test("a suite that refers to a Service that is not started and in which all tests pass is completed, and its Limitation says that nothing failed", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  stubSuite(t, suiteRunOf(input, foundAdd, passedAdd, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusCompleted);
  assert.ok(!res.reasonCode, "no reason code");
  const marks = limitationsOfCode(res, "service_not_started");
  assert.equal(marks.length, 1);
  assert.ok(
    marks[0]?.message.includes("No test or hook of the suite failed"),
    marks[0]?.message,
  );
  assert.ok(!marks[0]?.message.includes("is partial"), marks[0]?.message);
});

test("a suite that refers to a Service that is not started and in which a test fails stays partial", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
  assert.ok(
    limitationsOfCode(res, "service_not_started")[0]?.message.includes(
      "tests.existing is partial",
    ),
  );
});

test("a failed hook of an affected suite is no Gate either", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  const hook = `{"ev":"hook_fail","title":"\\"before all\\" hook in \\"add\\"","hookType":"before all","scope":"add","scopePath":["add"],"file":"/work/test/add.test.js","err":{"name":"Error","message":"boom","stack":"Error: boom"}}`;
  stubSuite(t, suiteRunOf(input, foundAdd, hook, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  assert.equal(res.findings[0]?.gate, false);
  assert.equal(res.findings[0].confidence, ConfidenceSuspected);
  assert.ok(res.findings[0].message.includes("minio"));
});

test("a package without a reference keeps its Gates", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  assert.equal(res.findings[0]?.gate, true);
  assert.equal(res.findings[0].confidence, ConfidenceConfirmed);
  assert.equal(res.status, StatusCompleted);
  assert.deepEqual(limitationsOfCode(res, "service_not_started"), []);
});

test("a failing test whose Evidence shows a lookup error for the Service marks its suite", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedLookup, endOfSuite),
  );

  const res = await runTestsExisting(input);

  const f = res.findings?.[0];
  assert.equal(f?.gate, false);
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.ok(f.message.includes("minio"));
  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
  const got = limitationsOfCode(res, "service_not_started");
  const [l] = got;
  assert.equal(got.length, 1);
  assert.ok(l);
  assert.ok(l.message.includes("EAI_AGAIN"));
  assert.equal(l.path, "package.json", "a runtime mark points at the manifest");
});

test("a lookup error for another host marks nothing", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  const other = failedLookup.replaceAll("minio", "minio.example.com");
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, other, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.[0]?.gate, true);
  assert.equal(res.status, StatusCompleted);
});

test("a lookup error for a Service the Run started marks nothing", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  const other = failedLookup.replaceAll("minio", "redis");
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, other, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.[0]?.gate, true);
  assert.equal(res.status, StatusCompleted);
});

test("a runtime mark affects only the suite whose test failed", async (t) => {
  const input = twoSuiteInput(t);
  const pkg = input.context.package;
  assert.ok(pkg);
  pkg.serviceRefs = [];
  input.project.services = [minio];
  stubSuites(t, (i, ran) =>
    ran === 0
      ? suiteRunOf(i, foundAdd, foundSub, passedAdd, failedOther, endOfSuite)
      : suiteRunOf(i, foundAdd, foundSub, passedAdd, failedLookup, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 2);
  assert.equal(
    res.findings[0]?.gate,
    true,
    "the unaffected suite keeps its Gate",
  );
  assert.equal(res.findings[1]?.gate, false);
  assert.equal(res.findings[1].confidence, ConfidenceSuspected);
  const got = limitationsOfCode(res, "service_not_started");
  assert.equal(got.length, 1);
  assert.ok(got[0]?.message.includes("test:api"));
  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
  assert.ok(res.reason?.includes("test:api"));
});

test("a static reference marks every suite of the package with a Limitation each", async (t) => {
  const input = twoSuiteInput(t);
  input.project.services = [minio];
  const pkg = input.context.package;
  assert.ok(pkg);
  pkg.serviceRefs = [{ service: "minio", file: "test/.test.env", line: 3 }];
  stubSuites(t, (i) => suiteRunOf(i, foundAdd, passedAdd, endOfSuite));

  const res = await runTestsExisting(input);

  const got = limitationsOfCode(res, "service_not_started");
  assert.equal(got.length, 2);
  assert.ok(got[0]?.message.includes("test:unit"));
  assert.ok(got[1]?.message.includes("test:api"));
});

test("of two marked suites only the one with a failure makes the package partial, and the reason names only that suite", async (t) => {
  const input = twoSuiteInput(t);
  input.project.services = [minio];
  const pkg = input.context.package;
  assert.ok(pkg);
  pkg.serviceRefs = [{ service: "minio", file: "test/.test.env", line: 3 }];
  stubSuites(t, (i, ran) =>
    ran === 0
      ? suiteRunOf(i, foundAdd, passedAdd, endOfSuite)
      : suiteRunOf(i, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
  assert.ok(res.reason?.includes("test:api"), res.reason);
  assert.ok(!(res.reason ?? "").includes("test:unit"), res.reason);
  const got = limitationsOfCode(res, "service_not_started");
  assert.equal(got.length, 2, "a Limitation per marked suite");
  assert.ok(got[0]?.message.includes("No test or hook of the suite failed"));
  assert.ok(got[1]?.message.includes("tests.existing is partial"));
});

test("two marked suites in which every test passes leave the package completed", async (t) => {
  const input = twoSuiteInput(t);
  input.project.services = [minio];
  const pkg = input.context.package;
  assert.ok(pkg);
  pkg.serviceRefs = [{ service: "minio", file: "test/.test.env", line: 3 }];
  stubSuites(t, (i) => suiteRunOf(i, foundAdd, passedAdd, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusCompleted);
  assert.ok(!res.reasonCode, "no reason code");
  assert.equal(limitationsOfCode(res, "service_not_started").length, 2);
});

test("a failed test that the Inventory counts keeps a marked suite partial even when its Finding is not there", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  const run = suiteRunOf(
    input,
    foundAdd,
    foundSub,
    passedAdd,
    failedOther,
    endOfSuite,
  );
  run.findings = [];
  stubSuite(t, run);

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
});

test("a failed hook keeps a marked suite partial", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  const hook = `{"ev":"hook_fail","title":"\\"before all\\" hook in \\"add\\"","hookType":"before all","scope":"add","scopePath":["add"],"file":"/work/test/add.test.js","err":{"name":"Error","message":"boom","stack":"Error: boom"}}`;
  stubSuite(t, suiteRunOf(input, foundAdd, hook, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, "service_not_started");
});

test("a load failure with a lookup error in an affected suite is no Gate, but other load failures are", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  const lookup = `{"ev":"file_fail","file":"/work/test/add.test.js","text":"Error: getaddrinfo ENOTFOUND other-host\\n    at /work/test/add.test.js:1:1"}`;
  const syntax = `{"ev":"file_fail","file":"/work/test/b.test.js","text":"SyntaxError: Unexpected token"}`;
  stubSuite(t, suiteRunOf(input, lookup, syntax, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 2);
  for (const f of res.findings) {
    const isLookup = f.title.includes("add.test.js");
    assert.equal(f.gate, !isLookup, `${f.title} gate`);
  }
});

// A setup file that fetches from the Service and throws a plain Error shows
// no lookup code (the project's own error hides it), but the suite refers to
// the Service by name, so the failure is not blamed on the project. A
// defect of the code itself still is a Gate.
test("a load failure without a lookup code in a statically marked suite is no Gate unless it is a code defect", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  const setup = `{"ev":"file_fail","file":"/work/test/setup.js","text":"Error: The cache fill of the test setup failed:\\nCache update step failed: step=translations\\n    at fillCaches (/work/test/setup.js:68:15)"}`;
  const syntax = `{"ev":"file_fail","file":"/work/test/b.test.js","text":"SyntaxError: Unexpected token"}`;
  const missing = `{"ev":"file_fail","file":"/work/test/c.test.js","text":"Error: Cannot find module './nope'\\nRequire stack:\\n- /work/test/c.test.js"}`;
  stubSuite(t, suiteRunOf(input, setup, syntax, missing, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 3);
  for (const f of res.findings) {
    const isSetup = f.title.includes("setup.js");
    assert.equal(f.gate, !isSetup, `${f.title} gate`);
  }
});

test("a load failure without a lookup code in a package without a reference keeps its Gate", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  const setup = `{"ev":"file_fail","file":"/work/test/setup.js","text":"Error: The cache fill of the test setup failed"}`;
  stubSuite(t, suiteRunOf(input, setup, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  assert.equal(res.findings[0]?.gate, true);
});

// --- beyond the Go tests ---

test("the note of a Finding that reads a marked suite is worded for a warning or a note", () => {
  const f = (severity: Finding["severity"]): Finding =>
    newFinding({ severity, message: "m.", limitations: [] });
  const warning = f(SeverityWarning);
  noteServicesNotStarted(warning, "scripts.test", ["minio"]);
  assert.equal(
    warning.message,
    "m. The suite `scripts.test` may need the compose Service minio, which the Run did not start, so this warning may come from that and not from the project.",
  );
  assert.equal(warning.confidence, ConfidenceSuspected);
  assert.deepEqual(warning.limitations, [serviceNotStarted]);
  const note = f(SeverityNote);
  noteServicesNotStarted(note, "s", ["a", "b"]);
  assert.ok(note.message.includes("Service a, b,"));
  assert.ok(note.message.includes("this note may"));
  const untouched = f(SeverityWarning);
  noteServicesNotStarted(untouched, "s", []);
  assert.equal(untouched.message, "m.");
});

test("a lookup or connection error names the host only as the looked-up host or the address", () => {
  for (const [text, want] of [
    ["getaddrinfo ENOTFOUND minio", "ENOTFOUND"],
    ["getaddrinfo EAI_AGAIN minio", "EAI_AGAIN"],
    ["connect ECONNREFUSED minio:9000", "ECONNREFUSED"],
    ["connect EHOSTUNREACH minio", "EHOSTUNREACH"],
    ["connect ETIMEDOUT minio:9000", "ETIMEDOUT"],
    ["Error: connect ECONNREFUSED minio:9000\n    at x", "ECONNREFUSED"],
    ["getaddrinfo ENOTFOUND minio.", "ENOTFOUND"],
    ["(connect ECONNREFUSED minio:9000)", "ECONNREFUSED"],
    // not the host
    ["getaddrinfo ENOTFOUND minio.example.com", undefined],
    ["getaddrinfo ENOTFOUND my-minio", undefined],
    ["getaddrinfo ENOTFOUND minio2", undefined],
    ["connect ECONNREFUSED minio:port", undefined],
    ["connect ECONNREFUSED 127.0.0.1:9000", undefined],
    // a lookup is for a host without a port
    ["getaddrinfo ENOTFOUND minio:9000", undefined],
    // the host is named, but not as what the error is for
    [
      "at /work/minio/test/add.test.js:1:1\nconnect ECONNREFUSED 10.0.0.2:1",
      undefined,
    ],
    ["minio ENOTFOUND", undefined],
    ["http://minio/x", undefined],
    ["connect ECONNRESET minio:9000", undefined],
  ] as const) {
    assert.equal(hostErrorFor(text, "minio"), want, text);
  }
  assert.equal(hostErrorFor("getaddrinfo ENOTFOUND ", ""), undefined);
});

// --- the Checks that read a marked suite's runs ---
//
// The Findings of the Checks that read a marked suite's runs carry the same
// note as its failing tests, worded for what they are, and are suspected.
// They are no Gates anyway, and their scoring does not change.

/**
 * readableRun is a run of the suite with the events and Findings a real run
 * gives, for tests.existing and for the Checks that read the run.
 */
function readableRun(input: Input, ...events: string[]): Result {
  const run = suiteRunOf(input, ...events);
  run.command = ["node", "x"];
  run.suite = {
    selected: true,
    stderr: Buffer.alloc(0),
    events: parseTestEvents(Buffer.from(events.join("\n") + "\n")),
    hung: false,
    runner: input.suite()?.runner ?? "mocha",
  };
  return run;
}

/** openSocketRun is a run of the suite that left a socket open. */
function openSocketRun(input: Input, ...events: string[]): Result {
  return readableRun(
    input,
    ...events,
    `{"ev":"end","resources":["TCPSocketWrap"]}`,
  );
}

/**
 * markedFlakyInput is a package with two tests, whose env file refers to the
 * compose Service minio, which the Run does not start, unless isStatic is
 * false.
 */
function markedFlakyInput(t: TestContext, isStatic: boolean): Input {
  const files: Record<string, string> = {
    "test/add.test.js": "x",
    "src/index.js": "x",
  };
  if (isStatic) {
    files["test/.test.env"] = "HOST=http://minio:9000/x\n";
  }
  return serviceInput(t, files);
}

/** okReadableRun is a first run in which both tests passed. */
const okReadableRun = (input: Input): Result =>
  readableRun(input, foundAdd, foundSub, passedAdd, passedSub, endOfSuite);

/**
 * wantServiceNote fails unless the Finding carries the note for the suite
 * and the Service, worded for a warning, and is suspected.
 */
function wantServiceNote(
  f: Finding | undefined,
  suite: string,
  what: string,
): void {
  assert.ok(f);
  const note = `The suite \`${suite}\` may need the compose Service minio, which the Run did not start, so this ${what} may come from that and not from the project.`;
  assert.ok(
    f.message.includes(note),
    `${ruleOf(f)} lacks the note ${note}: ${f.message}`,
  );
  assert.equal(f.confidence, ConfidenceSuspected, ruleOf(f));
  assert.deepEqual(f.limitations, [serviceNotStarted], ruleOf(f));
  assert.equal(f.gate, false, `${ruleOf(f)} is a Gate`);
}

function wantNoServiceNote(
  f: Finding | undefined,
  confidence: Finding["confidence"],
): void {
  assert.ok(f);
  assert.ok(
    !f.message.includes("minio") &&
      f.confidence === confidence &&
      f.limitations.length === 0,
    `${ruleOf(f)} of an unmarked suite changed: ${f.confidence}, ${JSON.stringify(f.limitations)}, ${f.message}`,
  );
}

const serviceLimitationsOf = (res: Result): Limitation[] =>
  limitationsOfCode(res, serviceNotStarted);

/**
 * wantOwnServiceLimitation fails unless the Check, whose own run marked the
 * suite of scripts.test, reports the Limitation its Findings refer to: the
 * first run did not mark the suite, so tests.existing has none.
 */
function wantOwnServiceLimitation(res: Result, checkID: string): void {
  const got = serviceLimitationsOf(res);
  assert.equal(
    got.length,
    1,
    `${checkID} has ${String(got.length)} service_not_started Limitations: ${JSON.stringify(res.limitations)}`,
  );
  const l = got[0];
  assert.ok(l);
  assert.equal(l.check_id, checkID);
  assert.notEqual(l.path, null);
  for (const want of ["`scripts.test`", "minio", "EAI_AGAIN"]) {
    assert.ok(
      l.message.includes(want),
      `Limitation lacks ${want}: ${l.message}`,
    );
  }
}

const ofRule = (res: Result, rule: string): Finding[] =>
  (res.findings ?? []).filter((f) => ruleOf(f) === rule);

test("flaky tests and notes of a statically marked suite carry the note", async (t) => {
  const input = markedFlakyInput(t, true);
  threeRuns(
    t,
    (i) => readableRun(i, foundAdd, foundSub, passedAdd, passedSub, endOfSuite),
    (i) => readableRun(i, foundAdd, foundSub, failedAdd, passedSub, endOfSuite),
    (i) => readableRun(i, foundAdd, passedAdd, endOfSuite),
  );

  const res = await runCheck(testsFlakyID, input);

  assert.equal(res.findings?.length, 2, JSON.stringify(res.findings));
  const words: Record<string, string> = {
    "flaky-test": "warning",
    "test-in-some-runs": "note",
  };
  for (const f of res.findings ?? []) {
    wantServiceNote(f, "scripts.test", words[ruleOf(f)] ?? "");
  }
  assert.equal(metricValue(res, "flaky_tests"), 1, "the note changes no count");
});

test("a flaky test is marked by a lookup error its own repeat run saw", async (t) => {
  const input = markedFlakyInput(t, false);
  threeRuns(
    t,
    (i) => readableRun(i, foundAdd, foundSub, passedAdd, passedSub, endOfSuite),
    (i) =>
      readableRun(i, foundAdd, foundSub, passedAdd, failedLookup, endOfSuite),
    (i) => readableRun(i, foundAdd, foundSub, passedAdd, passedSub, endOfSuite),
  );

  const res = await runCheck(testsFlakyID, input);

  const fs = flakyFindings(res);
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  wantServiceNote(fs[0], "scripts.test", "warning");
  wantOwnServiceLimitation(res, testsFlakyID);
});

// A Service that the first run marked already has the Limitation of
// tests.existing, so tests.flaky does not add a second one.
test("a flaky test of a suite the first run marked adds no second Limitation", async (t) => {
  const input = markedFlakyInput(t, true);
  threeRuns(
    t,
    okReadableRun,
    (i) => readableRun(i, foundAdd, foundSub, failedAdd, passedSub, endOfSuite),
    okReadableRun,
  );

  const first = await runTestsExisting(input);
  const res = await runCheck(testsFlakyID, input);

  assert.equal(
    serviceLimitationsOf(first).length,
    1,
    `tests.existing: ${JSON.stringify(first.limitations)}`,
  );
  assert.deepEqual(
    serviceLimitationsOf(res),
    [],
    "tests.flaky repeats the Limitation of tests.existing",
  );
});

test("a flaky test of an unmarked suite stays as it was", async (t) => {
  const input = markedFlakyInput(t, false);
  threeRuns(
    t,
    okReadableRun,
    (i) => readableRun(i, foundAdd, foundSub, failedAdd, passedSub, endOfSuite),
    okReadableRun,
  );

  const res = await runCheck(testsFlakyID, input);

  const fs = flakyFindings(res);
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  wantNoServiceNote(fs[0], ConfidenceConfirmed);
});

test("unhandled rejections of a statically marked suite carry the note", async (t) => {
  const input = markedFlakyInput(t, true);
  input.selection = selectionWithout(testsFlakyID);
  stubRuns(t, (i, n) =>
    n === 1
      ? okReadableRun(i)
      : readableRun(i, foundAdd, foundSub, rejectedAdd, passedSub, endOfSuite),
  );

  const res = await runCheck(runtimeUnhandledRejectionsID, input);

  const fs = ofRule(res, "unhandled-rejection");
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  wantServiceNote(fs[0], "scripts.test", "warning");
});

test("a strict run crash of a statically marked suite carries the note", async (t) => {
  const input = markedFlakyInput(t, true);
  input.selection = selectionWithout(testsFlakyID);
  stubRuns(t, (i, n) =>
    n === 1 ? okReadableRun(i) : crashedRun(i, passedAdd),
  );

  const res = await runCheck(runtimeUnhandledRejectionsID, input);

  assert.equal(res.findings?.length, 1, JSON.stringify(res.findings));
  assert.equal(
    ruleOf(res.findings[0] ?? newFinding()),
    "unhandled-rejection-crash",
  );
  wantServiceNote(res.findings[0], "scripts.test", "warning");
});

test("an unhandled rejection is marked by a lookup error the strict run saw", async (t) => {
  const input = markedFlakyInput(t, false);
  input.selection = selectionWithout(testsFlakyID);
  stubRuns(t, (i, n) =>
    n === 1
      ? okReadableRun(i)
      : readableRun(i, foundAdd, foundSub, passedAdd, failedLookup, endOfSuite),
  );

  const res = await runCheck(runtimeUnhandledRejectionsID, input);

  const fs = ofRule(res, "unhandled-rejection");
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  wantServiceNote(fs[0], "scripts.test", "warning");
  wantOwnServiceLimitation(res, runtimeUnhandledRejectionsID);
});

test("an unhandled rejection of an unmarked suite stays as it was", async (t) => {
  const input = markedFlakyInput(t, false);
  input.selection = selectionWithout(testsFlakyID);
  stubRuns(t, (i, n) =>
    n === 1
      ? okReadableRun(i)
      : readableRun(i, foundAdd, foundSub, rejectedAdd, passedSub, endOfSuite),
  );

  const res = await runCheck(runtimeUnhandledRejectionsID, input);

  const fs = ofRule(res, "unhandled-rejection");
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  wantNoServiceNote(fs[0], "likely");
});

test("open resources of a statically marked suite carry the note", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  stubSuite(t, openSocketRun(input, foundAdd, passedAdd));

  await runTestsExisting(input);
  const res = await runCheck(runtimeWarningsID, input);

  assert.equal(res.findings?.length, 1, JSON.stringify(res.findings));
  assert.equal(ruleOf(res.findings[0] ?? newFinding()), "open-resources");
  wantServiceNote(res.findings[0], "scripts.test", "warning");
});

test("open resources of an unmarked suite stay as they were", async (t) => {
  const input = serviceInput(t, { "test/add.test.js": "x" });
  stubSuite(t, openSocketRun(input, foundAdd, passedAdd));

  const res = await runCheck(runtimeWarningsID, input);

  assert.equal(res.findings?.length, 1, JSON.stringify(res.findings));
  wantNoServiceNote(res.findings[0], ConfidenceConfirmed);
});

test("only the suite with the runtime mark gets the note on its warnings", async (t) => {
  const input = twoSuiteInput(t);
  assert.ok(input.context.package);
  input.context.package.serviceRefs = [];
  input.project.services = [minio];
  stubSuites(t, (i, ran) =>
    ran === 0
      ? openSocketRun(i, foundAdd, foundSub, passedAdd, failedOther)
      : openSocketRun(i, foundAdd, foundSub, passedAdd, failedLookup),
  );

  const res = await runCheck(runtimeWarningsID, input);

  assert.equal(res.findings?.length, 2, JSON.stringify(res.findings));
  wantNoServiceNote(res.findings[0], ConfidenceConfirmed);
  wantServiceNote(res.findings[1], "test:api", "warning");
});

test("a marked suite makes only tests.existing partial and not runtime.warnings", async (t) => {
  const input = serviceInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "HOST=http://minio:9000/x\n",
  });
  stubSuite(
    t,
    readableRun(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const tests = await runTestsExisting(input);
  const warnings = await runCheck(runtimeWarningsID, input);

  assert.equal(tests.status, StatusPartial);
  assert.equal(tests.reasonCode, "service_not_started");
  assert.equal(warnings.status, StatusCompleted);
  assert.equal(warnings.reasonCode, undefined);
  assert.equal(warnings.reason, undefined);
  for (const l of warnings.limitations ?? []) {
    assert.ok(
      !l.message.includes("Pass rate"),
      `runtime.warnings talks about the Pass rate: ${l.message}`,
    );
  }
});

// --- Init services ---
//
// A compose service the Run does not start that prepares a Service the Run
// does start (here migrate, which creates the schema in postgres) marks the
// suites that may use that Service, as a Service the Run did not start does:
// no Gates for their failed tests and hooks, a note, a Limitation with the
// reason code init_service_not_started, tests.existing partial.

const initServiceCode = "init_service_not_started";

const migrateCompose = `services:
  postgres:
    image: postgres:17-alpine
  migrate:
    build: .
    command: npm run migrate
    depends_on:
      - postgres
`;

/** initInput is a package with the compose file above and the given files. */
function initInput(
  t: TestContext,
  files: Record<string, string>,
  compose = migrateCompose,
): Input {
  const input = suiteInput(t, { ...files, "docker-compose.yml": compose });
  input.shared = new Shared();
  return input;
}

const failedMissingTable = `{"ev":"result","id":2,"outcome":"failed","duration":5,"err":{"name":"error","message":"relation \\"schema_migrations\\" does not exist","stack":"error: relation \\"schema_migrations\\" does not exist\\n    at Context.<anonymous> (/work/test/add.test.js:9:12)"}}`;

const migrateInit: InitService = {
  name: "migrate",
  file: "docker-compose.yml",
  command: "npm run migrate",
  prepares: ["postgres"],
  criteria: ["build_section"],
  evidence: ["script_name"],
  package: "",
};

const initPartOfNote =
  "the Service postgres, which the Init service migrate prepares, and the Run did not start migrate";
const initNoteOfMigrate = "may need " + initPartOfNote;

test("a failure in a suite that refers to the Service an Init service prepares is no Gate", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "PORT=1\nDB=postgres://postgres@postgres:5432/db\n",
  });
  stubSuite(
    t,
    suiteRunOf(
      input,
      foundAdd,
      foundSub,
      passedAdd,
      failedMissingTable,
      endOfSuite,
    ),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  const f = res.findings[0];
  assert.equal(f?.gate, false);
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.ok(f.message.includes(initNoteOfMigrate), f.message);
  assert.ok(f.message.includes("not from the project"), f.message);
  assert.deepEqual(f.limitations, [initServiceCode]);
  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, initServiceCode);
  assert.ok(res.reason?.includes("Init service migrate"), res.reason);
  assert.deepEqual(limitationsOfCode(res, serviceNotStarted), []);
  const got = limitationsOfCode(res, initServiceCode);
  assert.equal(got.length, 1);
  const l = got[0];
  assert.equal(l?.check_id, "tests.existing");
  assert.equal(l.path, "docker-compose.yml");
  for (const want of [
    "`scripts.test`",
    "Init service migrate",
    "`npm run migrate`",
    "postgres",
    "the service has a build section",
    "`test/.test.env`",
    "line 2",
    "heuristic",
    "not Gates",
  ]) {
    assert.ok(l.message.includes(want), `${l.message} lacks ${want}`);
  }
});

test("a suite that may use the prepared Service and in which all tests pass is completed, and its Limitation says that nothing failed", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "DB=postgres://postgres:5432/db\n",
  });
  stubSuite(t, suiteRunOf(input, foundAdd, passedAdd, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusCompleted);
  assert.ok(!res.reasonCode, "no reason code");
  const marks = limitationsOfCode(res, initServiceCode);
  assert.equal(marks.length, 1);
  assert.ok(
    marks[0]?.message.includes("No test or hook of the suite failed"),
    marks[0]?.message,
  );
});

test("a suite that may use the prepared Service and in which a test fails stays partial", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "DB=postgres://postgres:5432/db\n",
  });
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, initServiceCode);
});

test("a failed hook of a suite that may use the prepared Service is no Gate either", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "DB=postgres://postgres:5432/db\n",
  });
  const hook = `{"ev":"hook_fail","title":"\\"after each\\" hook in \\"add\\"","hookType":"after each","scope":"add","scopePath":["add"],"file":"/work/test/add.test.js","err":{"name":"Error","message":"relation \\"users\\" does not exist","stack":"Error"}}`;
  stubSuite(t, suiteRunOf(input, foundAdd, hook, endOfSuite));

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.length, 1);
  assert.equal(res.findings[0]?.gate, false);
  assert.equal(res.findings[0].confidence, ConfidenceSuspected);
});

test("without any reference to the prepared Service every suite is marked, with a Limitation each", async (t) => {
  const input = twoSuiteInput(t);
  input.project.initServices = [migrateInit];
  const pkg = input.context.package;
  assert.ok(pkg);
  pkg.initServiceRefs = [
    { initService: "migrate", services: ["postgres"], file: "", line: 0 },
  ];
  stubSuites(t, (i) => suiteRunOf(i, foundAdd, foundSub, failedMissingTable));

  const res = await runTestsExisting(input);

  const got = limitationsOfCode(res, initServiceCode);
  assert.equal(got.length, 2);
  assert.ok(got[0]?.message.includes("`test:unit`"));
  assert.ok(got[1]?.message.includes("`test:api`"));
  for (const l of got) {
    assert.ok(
      l.message.includes("No package of the project refers to postgres"),
      l.message,
    );
  }
  for (const f of res.findings ?? []) {
    assert.equal(f.gate, false, f.title);
  }
  assert.equal(res.status, StatusPartial);
});

test("only the package that names the prepared Service is marked", async (t) => {
  const root = writeTree(t, {
    "package.json": `{"scripts":{"test":"mocha"}}`,
    "docker-compose.yml": migrateCompose,
    "api/package.json": `{"scripts":{"test":"mocha"}}`,
    "api/test/add.test.js": "x",
    "api/.env.test": "DB=postgres://postgres:5432/db\n",
    "web/package.json": `{"scripts":{"test":"mocha"}}`,
    "web/test/add.test.js": "x",
  });
  const proj = discover(root);
  const inputOf = (path: string): Input => {
    const context = proj.contexts.find((c) => c.path === path);
    assert.ok(context, path);
    const input = new Input({
      project: proj,
      context,
      originalPath: "/orig",
      snapshotDir: root,
    });
    input.shared = new Shared();
    return input;
  };
  stubSuites(t, (i) =>
    suiteRunOf(
      i,
      foundAdd,
      foundSub,
      passedAdd,
      failedMissingTable,
      endOfSuite,
    ),
  );

  const api = await runTestsExisting(inputOf("api"));
  const web = await runTestsExisting(inputOf("web"));

  assert.equal(api.findings?.[0]?.gate, false);
  assert.equal(api.status, StatusPartial);
  assert.equal(limitationsOfCode(api, initServiceCode).length, 1);
  assert.equal(
    web.findings?.[0]?.gate,
    true,
    "the other package keeps its Gate",
  );
  assert.equal(web.status, StatusCompleted);
  assert.deepEqual(limitationsOfCode(web, initServiceCode), []);
});

test("a one-off service that depends on no Service the Run starts marks nothing", async (t) => {
  const input = initInput(
    t,
    {
      "test/add.test.js": "x",
      "test/.test.env": "DB=postgres://postgres:5432/db\n",
    },
    `services:
  postgres:
    image: postgres:17-alpine
  migrate:
    build: .
    command: npm run migrate
`,
  );
  stubSuite(
    t,
    suiteRunOf(
      input,
      foundAdd,
      foundSub,
      passedAdd,
      failedMissingTable,
      endOfSuite,
    ),
  );

  const res = await runTestsExisting(input);

  assert.equal(res.findings?.[0]?.gate, true);
  assert.equal(res.findings[0].confidence, ConfidenceConfirmed);
  assert.equal(res.status, StatusCompleted);
  assert.deepEqual(limitationsOfCode(res, initServiceCode), []);
});

test("an Init service and a Service that is not started mark the same suite twice, each with its reason code", async (t) => {
  const input = initInput(
    t,
    {
      "test/add.test.js": "x",
      "test/.test.env":
        "DB=postgres://postgres:5432/db\nS3=http://minio:9000\n",
    },
    migrateCompose + "  minio:\n    image: quay.io/minio/minio:latest\n",
  );
  stubSuite(
    t,
    suiteRunOf(input, foundAdd, foundSub, passedAdd, failedOther, endOfSuite),
  );

  const res = await runTestsExisting(input);

  const f = res.findings?.[0];
  assert.equal(f?.gate, false);
  assert.deepEqual(f.limitations, [serviceNotStarted, initServiceCode]);
  assert.ok(f.message.includes("compose Service minio"), f.message);
  assert.ok(f.message.includes(initPartOfNote), f.message);
  assert.equal(limitationsOfCode(res, serviceNotStarted).length, 1);
  assert.equal(limitationsOfCode(res, initServiceCode).length, 1);
  assert.equal(res.status, StatusPartial);
  assert.equal(res.reasonCode, serviceNotStarted);
});

test("the note of a Finding that reads a suite that may use a prepared Service names the Init service", () => {
  const f = newFinding({
    severity: SeverityWarning,
    message: "m.",
    limitations: [],
  });
  const init = { ...migrateInit, prepares: ["postgres", "redis"] };
  noteServicesNotStarted(f, "scripts.test", [init]);
  assert.equal(
    f.message,
    "m. The suite `scripts.test` may need the Services postgres, redis, which the Init service migrate prepares, and the Run did not start migrate, so this warning may come from that and not from the project.",
  );
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.deepEqual(f.limitations, [initServiceCode]);
});

test("open resources of a suite that may use a prepared Service carry the note", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "test/.test.env": "DB=postgres://postgres:5432/db\n",
  });
  stubSuite(
    t,
    openSocketRun(input, foundAdd, foundSub, passedAdd, failedMissingTable),
  );

  await runTestsExisting(input);
  const res = await runCheck(runtimeWarningsID, input);

  assert.equal(res.findings?.length, 1, JSON.stringify(res.findings));
  const f = res.findings[0];
  assert.ok(f);
  assert.ok(f.message.includes(initNoteOfMigrate), f.message);
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.deepEqual(f.limitations, [initServiceCode]);
  assert.equal(f.gate, false);
  assert.equal(res.status, StatusCompleted, "only tests.existing is partial");
  assert.equal(res.reasonCode, undefined);
});

test("flaky tests of a suite that may use a prepared Service carry the note", async (t) => {
  const input = initInput(t, {
    "test/add.test.js": "x",
    "src/index.js": "x",
    "test/.test.env": "DB=postgres://postgres:5432/db\n",
  });
  threeRuns(
    t,
    okReadableRun,
    (i) => readableRun(i, foundAdd, foundSub, failedAdd, passedSub, endOfSuite),
    okReadableRun,
  );

  const first = await runTestsExisting(input);
  const res = await runCheck(testsFlakyID, input);

  const fs = flakyFindings(res);
  assert.equal(fs.length, 1, JSON.stringify(res.findings));
  const f = fs[0];
  assert.ok(f);
  assert.ok(f.message.includes(initNoteOfMigrate), f.message);
  assert.equal(f.confidence, ConfidenceSuspected);
  assert.deepEqual(f.limitations, [initServiceCode]);
  assert.equal(limitationsOfCode(first, initServiceCode).length, 1);
  assert.deepEqual(
    limitationsOfCode(res, initServiceCode),
    [],
    "tests.flaky repeats no Limitation of tests.existing",
  );
});
