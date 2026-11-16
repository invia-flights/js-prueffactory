// Which values of a gitleaks match reach redaction (spec 21, ticket 03, findings
// X8 and X9): Seam A with the stand-in docker, which answers the secret scan
// with a report the test prepared. Every secret here is made up.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { check } from "../../dev/reportcheck/main.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";
import { filesBelow } from "./whole.testutil.ts";

interface RawReport {
  findings: {
    check_id: string;
    message: string;
    evidence: { text: string | null }[];
    locations: { path: string }[];
  }[];
  limitations: { reason_code: string; message: string }[];
  report_completeness: {
    redaction: {
      applied: boolean;
      count: number;
      reason: string | null;
      unread_values?: number;
    };
  };
}

function raw(r: StandInRun): RawReport {
  return JSON.parse(
    readFileSync(join(r.reportDir, "report.json"), "utf8"),
  ) as RawReport;
}

// leakAt is one entry of gitleaks' report for a secret at the 0-based byte
// offset col of line (1-based) of file, as gitleaks 8.30.1 numbers columns:
// 1-based from the start of the first line, one further right on every later
// line, the end column on the last character.
function leakAt(
  file: string,
  line: number,
  col: number,
  length: number,
  description: string,
): Record<string, unknown> {
  const shift = line > 1 ? 1 : 0;
  return {
    RuleID: "generic-api-key",
    Description: description,
    StartLine: line,
    EndLine: line,
    StartColumn: col + 1 + shift,
    EndColumn: col + length + shift,
    Match: "REDACTED",
    Secret: "REDACTED",
    File: "/snapshot/" + file,
  };
}

// The Description of an entry is the one text of the scan's answer that the
// Report shows, so the tests let it carry the value: a value that is not
// registered stays readable there.
function scanAnswer(...leaks: Record<string, unknown>[]) {
  return {
    match: { image: "gitleaks", cmd: "dir /snapshot" },
    exit: 2,
    stdout: JSON.stringify(leaks),
  };
}

function everyFileHolds(r: StandInRun, text: string): string[] {
  return filesBelow(r.reportDir).filter((p) => readFileSync(p).includes(text));
}

test("a token in a file of 17 MiB is redacted like any other and its Finding says so", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const token = "sk_prod_51Hq9ZtLmNvXw3RbKd8YcFgPa7JeUo2VnSi4TxCzMh6QlWrEy";
  const filler = "x".repeat(79) + "\n";
  const lines = Math.ceil((17 << 20) / filler.length);
  const tail = `const token = "${token}";\n`;
  writeFileSync(join(original, "big.txt"), filler.repeat(lines) + tail);

  const r = await standInRun(t, ["test", original], {
    containers: [
      scanAnswer(
        leakAt(
          "big.txt",
          lines + 1,
          tail.indexOf(token),
          token.length,
          `Uncovered a token, ${token}, in a big file.`,
        ),
      ),
    ],
  });

  assert.deepEqual(check(r.reportDir), []);
  assert.deepEqual(everyFileHolds(r, token), []);
  const f = raw(r).findings.find((x) => x.check_id === "security.secrets");
  assert.match(
    f?.message ?? "",
    /The value is redacted everywhere in this Report/,
  );
  assert.equal(f?.locations[0]?.path, "big.txt");
  assert.equal(raw(r).report_completeness.redaction.unread_values, 0);
  assert.ok(
    !raw(r).limitations.some(
      (l) => l.reason_code === "secret_values_not_redacted",
    ),
  );
});

test("the name of a secret stays readable while its value is redacted", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  const name = "STRIPE_WEBHOOK_SECRET";
  const value = "whsec_9fK3mQx7TzLw2VbN8sYcR4dJhP6aEuG1oXiA";
  const line = `${name}=${value}\n`;
  mkdirSync(join(original, "config"));
  writeFileSync(join(original, "config", `${name}.txt`), line);

  const r = await standInRun(t, ["test", original], {
    containers: [
      scanAnswer(
        leakAt(
          `config/${name}.txt`,
          1,
          0,
          line.length - 1,
          `Found a webhook secret named ${name} with the value ${value}.`,
        ),
      ),
    ],
  });

  assert.deepEqual(everyFileHolds(r, value), []);
  const doc = raw(r);
  const f = doc.findings.find((x) => x.check_id === "security.secrets");
  assert.equal(f?.locations[0]?.path, `config/${name}.txt`);
  assert.equal(
    f.evidence[0]?.text,
    `Found a webhook secret named ${name} with the value [REDACTED].`,
  );
  assert.ok(
    readFileSync(join(r.reportDir, "report.md"), "utf8").includes(name),
    "report.md lost the name",
  );
});

test("a value the tool cannot read is not said to be in a Finding that a deselected scan dropped", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  writeFileSync(join(original, "short.txt"), "key = abcdefgh12\n");

  const r = await standInRun(t, ["test", original, "--only", "syntax.parse"], {
    containers: [scanAnswer(leakAt("short.txt", 1, 6, 40, "Uncovered a key."))],
  });

  const doc = raw(r);
  assert.deepEqual(
    doc.findings.filter((x) => x.check_id === "security.secrets"),
    [],
  );
  assert.equal(doc.report_completeness.redaction.unread_values, 1);
  const lim = doc.limitations.find(
    (l) => l.reason_code === "secret_values_not_redacted",
  );
  assert.match(lim?.message ?? "", /^1 value that the secret scan flagged/);
  assert.doesNotMatch(lim?.message ?? "", /Findings of security\.secrets say/);
  assert.match(
    lim?.message ?? "",
    /security\.secrets was not selected, so the Report holds none of its Findings/,
  );
});

test("a value the tool cannot read is said to be unredacted, counted and never claimed redacted", async (t) => {
  const original = copyProject(t, "typed-js-handlers");
  writeFileSync(join(original, "short.txt"), "key = abcdefgh12\n");

  const r = await standInRun(t, ["test", original], {
    containers: [
      // The span reaches far beyond the end of the file.
      scanAnswer(leakAt("short.txt", 1, 6, 40, "Uncovered a key."), {
        ...leakAt("short.txt", 1, 6, 10, "Uncovered a key."),
        RuleID: "other-rule",
      }),
    ],
  });

  assert.deepEqual(check(r.reportDir), []);
  const doc = raw(r);
  const [unread, read] = doc.findings.filter(
    (x) => x.check_id === "security.secrets",
  );
  assert.match(
    unread?.message ?? "",
    /The tool could not read this value, so it is not redacted\. Check the Report for it before you share it\./,
  );
  assert.doesNotMatch(unread?.message ?? "", /is redacted everywhere/);
  assert.match(read?.message ?? "", /The value is redacted everywhere/);
  assert.equal(doc.report_completeness.redaction.unread_values, 1);
  const lim = doc.limitations.find(
    (l) => l.reason_code === "secret_values_not_redacted",
  );
  assert.match(lim?.message ?? "", /1 value/);
  assert.ok(
    doc.findings.every(
      (x) => x === unread || !x.message.includes("not redacted"),
    ),
  );
});
