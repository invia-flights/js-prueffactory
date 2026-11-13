import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { background } from "../gocompat/context.ts";
import { utf8Length } from "../gocompat/strings.ts";
import { Logger } from "../progress/progress.ts";
import { newRedactor } from "../redact/redact.ts";
import { finalize } from "../resultset/finalize.ts";
import {
  type Set as ResultSet,
  StatusCompleted,
  TestFailed,
} from "../resultset/types.ts";
import {
  newFinding,
  newLimitation,
  newLocation,
  newService,
  newTestCase,
} from "../resultset/zero.ts";
import type { Snapshot } from "../snapshot/snapshot.ts";
import { tempDir } from "../testkit/fs.testutil.ts";
import { write } from "../writer/writer.ts";
import { finding } from "../resultset/resultsettest/findings.testutil.ts";
import { minimal } from "../resultset/resultsettest/sample.testutil.ts";
import { assemble } from "./assemble.ts";
import {
  entry,
  fakeCheck,
  Lines,
  planned,
  runState,
  selection,
} from "./engine.testutil.ts";
import { type ExecResult, execResult, newExec } from "./execution.ts";
import { repairTrustedText } from "./trusted_text.ts";

// What a coding agent can rely on in the trusted fields of report.json,
// whatever a Check wrote into them: title, message, an execution's reason, a
// Service's reason and a Limitation's message (spec 21, ticket 10).

const bidi = "\u{202e}";
const zeroWidth = "\u{200b}";

/** A line break, a bidi control, a zero-width and a control character, then z's. */
function hostile(extra: number): string {
  return `first line\nsecond line ${bidi}${zeroWidth}\u0007${"z".repeat(extra)}`;
}

function resultOf(
  id: string,
  fields: Partial<ExecResult> = {},
  reason: string | null = null,
): ExecResult {
  const p = planned({
    key: `k-${id}`,
    entry: entry(id),
    check: fakeCheck({ status: StatusCompleted }),
  });
  const e = newExec(p);
  e.status = StatusCompleted;
  e.reason = reason;
  return execResult(p, e, fields);
}

/** assembled runs the engine's assemble step over the results of a Run. */
async function assembled(
  t: TestContext,
  results: ExecResult[],
): Promise<{ set: ResultSet; stderr: string }> {
  const lines = new Lines();
  const r = runState(t, { log: new Logger(lines) });
  r.results = results;
  const snap = {
    algorithm: "test",
    dir: "/nonexistent-snapshot-dir",
    hash: "",
    fileCount: 0,
    excluded: [],
  } as unknown as Snapshot;
  if (r.proj === null) {
    throw new Error("runState gives a project");
  }
  const set = await assemble(r, background(), snap, r.proj, selection({}));
  return { set, stderr: lines.text };
}

function repairLines(stderr: string): string[] {
  return stderr.split("\n").filter((l) => l.includes("repaired"));
}

test("a Finding message with a line break, a bidi control and 120 KB is one short line and counts once", async (t) => {
  const finding = newFinding({
    id: "f1",
    check_id: "tests.existing",
    title: "a title",
    message: hostile(120_000),
  });
  const { set, stderr } = await assembled(t, [
    resultOf("tests.existing", { findings: [finding] }),
  ]);
  const got = set.findings[0]?.message ?? "";
  assert.ok(!/[\n\r]/.test(got), "one line");
  assert.ok(!got.includes(bidi), "no bidi control");
  assert.ok(!got.includes(zeroWidth), "no format character");
  assert.ok(!got.includes("\u0007"), "no control character");
  assert.ok(got.startsWith("first line second line "), got.slice(0, 40));
  assert.equal(utf8Length(got), 2000);
  assert.equal(set.report_completeness.trusted_text_repaired, 1);
  const lines = repairLines(stderr);
  assert.equal(lines.length, 1, stderr);
  assert.ok(lines[0]?.includes("tests.existing"));
  assert.ok(lines[0]?.includes("message"));
  assert.ok(!lines[0]?.includes("first line"), "no text of the field");
  assert.ok(!lines[0]?.includes("zzz"), "no text of the field");
});

interface FieldCase {
  field: string;
  cap: number;
  build: (text: string) => { fields: Partial<ExecResult>; reason?: string };
  read: (s: ResultSet) => string;
  names: string;
}

const cases: FieldCase[] = [
  {
    field: "a Finding's title",
    cap: 300,
    build: (text) => ({
      fields: {
        findings: [
          newFinding({ id: "f1", check_id: "syntax.parse", title: text }),
        ],
      },
    }),
    read: (s) => s.findings[0]?.title ?? "",
    names: "title",
  },
  {
    field: "a Finding's message",
    cap: 2000,
    build: (text) => ({
      fields: {
        findings: [
          newFinding({ id: "f1", check_id: "syntax.parse", message: text }),
        ],
      },
    }),
    read: (s) => s.findings[0]?.message ?? "",
    names: "message",
  },
  {
    field: "an execution's reason",
    cap: 2000,
    build: (text) => ({ fields: {}, reason: text }),
    read: (s) => s.checks[0]?.reason ?? "",
    names: "reason",
  },
  {
    field: "a Service's reason",
    cap: 2000,
    build: (text) => ({
      fields: {
        services: [
          newService({
            family: "postgres",
            compose_service: "db",
            status: "not_started",
            reason: text,
          }),
        ],
      },
    }),
    read: (s) => s.services[0]?.reason ?? "",
    names: "reason",
  },
  {
    field: "a Limitation's message",
    cap: 2000,
    build: (text) => ({
      fields: {
        limitations: [
          newLimitation({
            reason_code: "snapshot_symlink_skipped",
            check_id: "syntax.parse",
            message: text,
          }),
        ],
      },
    }),
    read: (s) => s.limitations[0]?.message ?? "",
    names: "message",
  },
];

for (const c of cases) {
  test(`${c.field} is repaired to one line within ${String(c.cap)} bytes and counted`, async (t) => {
    const { fields, reason } = c.build(hostile(c.cap * 3));
    const { set, stderr } = await assembled(t, [
      resultOf("syntax.parse", fields, reason ?? null),
    ]);
    const got = c.read(set);
    assert.ok(!/[\n\r]/.test(got));
    assert.ok(!got.includes(bidi) && !got.includes(zeroWidth));
    assert.ok(!got.includes("\u0007"));
    assert.equal(utf8Length(got), c.cap);
    assert.equal(set.report_completeness.trusted_text_repaired, 1);
    const lines = repairLines(stderr);
    assert.equal(lines.length, 1, stderr);
    assert.ok(lines[0]?.includes(c.names), lines[0]);
    assert.ok(!lines[0]?.includes("first line"), "no text of the field");
  });
}

test("a field with a multi-byte character at the cap is cut at a character", async (t) => {
  const title = "é".repeat(400); // 800 bytes
  const { set } = await assembled(t, [
    resultOf("syntax.parse", {
      findings: [newFinding({ id: "f1", check_id: "syntax.parse", title })],
    }),
  ]);
  assert.equal(set.findings[0]?.title, "é".repeat(150));
  assert.equal(set.report_completeness.trusted_text_repaired, 1);
});

test("fields that need no change are kept as they are and nothing is counted", async (t) => {
  const finding = newFinding({
    id: "f1",
    check_id: "syntax.parse",
    title: "Unexpected token",
    message: "The file does not parse: unexpected token at line 3.",
  });
  const { set, stderr } = await assembled(t, [
    resultOf(
      "syntax.parse",
      {
        findings: [finding],
        limitations: [
          newLimitation({
            reason_code: "x",
            message: "Fine text.",
            path: "a",
          }),
        ],
      },
      "a reason with unicode: ünï, 日本語",
    ),
  ]);
  assert.equal(set.report_completeness.trusted_text_repaired, 0);
  assert.equal(repairLines(stderr).length, 0);
  assert.equal(set.findings[0]?.title, "Unexpected token");
  assert.equal(
    set.findings[0].message,
    "The file does not parse: unexpected token at line 3.",
  );
  assert.equal(set.checks[0]?.reason, "a reason with unicode: ünï, 日本語");
  assert.equal(set.limitations[0]?.message, "Fine text.");
});

test("a text of exactly the cap is not a repair", async (t) => {
  const { set } = await assembled(t, [
    resultOf("syntax.parse", {
      findings: [
        newFinding({
          id: "f1",
          check_id: "syntax.parse",
          title: "t".repeat(300),
          message: "m".repeat(2000),
        }),
      ],
    }),
  ]);
  assert.equal(set.report_completeness.trusted_text_repaired, 0);
});

test("two repaired fields of one Finding count twice and print two lines", async (t) => {
  const { set, stderr } = await assembled(t, [
    resultOf("syntax.parse", {
      findings: [
        newFinding({
          id: "f1",
          check_id: "syntax.parse",
          title: "a\nb",
          message: "c\nd",
        }),
      ],
    }),
  ]);
  assert.equal(set.report_completeness.trusted_text_repaired, 2);
  assert.equal(repairLines(stderr).length, 2);
});

test("expected, actual, snippets, full titles and attempt errors are project text: cut to 4 KiB, line breaks and tabs kept, no repair counted", async (t) => {
  const text = `line one\n\tindented ${bidi}\u0007\r\nline two ${"y".repeat(10_000)}`;
  const finding = newFinding({
    id: "f1",
    check_id: "tests.existing",
    expected: text,
    actual: text,
    locations: [
      newLocation({ path: "a.js", snippet: { start_line: 1, text } }),
    ],
  });
  const testCase = newTestCase({
    full_title: text,
    outcome: TestFailed,
    attempts: [{ outcome: TestFailed, duration_ms: 1, error: text }],
  });
  const { set, stderr } = await assembled(t, [
    resultOf("tests.existing", {
      findings: [finding],
      testCases: [testCase],
    }),
  ]);
  const f = set.findings[0];
  const values = [
    f?.expected ?? "",
    f?.actual ?? "",
    f?.locations[0]?.snippet?.text ?? "",
    set.test_cases[0]?.full_title ?? "",
    set.test_cases[0]?.attempts[0]?.error ?? "",
  ];
  for (const got of values) {
    assert.equal(utf8Length(got), 4096);
    assert.ok(!got.includes("\u0007"), "control character dropped");
    assert.ok(got.startsWith(`line one\n\tindented ${bidi}\r\nline two `));
  }
  assert.equal(set.report_completeness.trusted_text_repaired, 0);
  assert.equal(repairLines(stderr).length, 0);
});

test("the validator accepts the repaired Report and both files show the counter", (t) => {
  const set = minimal();
  const bad = finding("src/a.js", "a title\nwith a break", true);
  bad.message = hostile(5000);
  set.findings = [bad];
  const lines = new Lines();
  set.report_completeness.trusted_text_repaired = repairTrustedText(
    set,
    new Logger(lines),
    newRedactor(),
  );
  finalize(set);
  const dir = join(tempDir(t), "report");
  write(dir, set, { json: true, markdown: true });
  const doc = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
    report_completeness: { trusted_text_repaired: number };
  };
  assert.equal(doc.report_completeness.trusted_text_repaired, 2);
  assert.ok(
    readFileSync(join(dir, "report.md"), "utf8").includes(
      "trusted fields repaired: 2",
    ),
  );
});

test("a known value that a zero-width or control character hid is not joined again by the repair", () => {
  // The value is invented (the prefix is the one this repository uses).
  const secret = "sk_prod_" + "Zq8vK3mXw9TnB2pL7dRf";
  const redactor = newRedactor();
  redactor.add(secret);
  for (const hidden of ["\u200b", "\u202e", "\u0007", "\u001b"]) {
    const set = minimal();
    const bad = finding("src/a.js", "a title", true);
    bad.message = `token ${secret.slice(0, 14)}${hidden}${secret.slice(14)} found`;
    bad.title = `title ${secret.slice(0, 11)}${hidden}${secret.slice(11)}`;
    set.findings = [bad];
    const lines = new Lines();

    const repaired = repairTrustedText(set, new Logger(lines), redactor);

    assert.ok(repaired > 0, JSON.stringify(hidden));
    const f = set.findings[0];
    assert.ok(f, "the Finding is kept");
    for (const text of [f.message, f.title]) {
      assert.ok(!text.includes("Zq8vK3"), `${JSON.stringify(hidden)}: ${text}`);
      assert.ok(text.includes("[REDACTED]"), text);
    }
  }
});

test("a known value that a control character hid in project text is not joined again when the control character is dropped", () => {
  const secret = "sk_prod_" + "Zq8vK3mXw9TnB2pL7dRf";
  const redactor = newRedactor();
  redactor.add(secret);
  const set = minimal();
  const f = finding("src/a.js", "a title", true);
  f.expected = `want ${secret.slice(0, 12)}\u0007${secret.slice(12)}`;
  f.actual = `got ${secret.slice(0, 9)}\u0001${secret.slice(9)}`;
  set.findings = [f];

  repairTrustedText(set, new Logger(new Lines()), redactor);

  const got = set.findings[0];
  assert.ok(got, "the Finding is kept");
  for (const text of [got.expected ?? "", got.actual ?? ""]) {
    assert.ok(!text.includes("Zq8vK3"), text);
    assert.ok(text.includes("[REDACTED]"), text);
  }
});
