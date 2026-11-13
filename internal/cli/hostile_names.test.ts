// Seam A with the stand-in docker, on the project hostile-names (spec 21,
// ticket 15; findings E5, X11, T11, P19): the names, scripts, titles, job
// names and Service names of the project carry a marker sentence, a line
// break, backticks, a Markdown heading and a bidi control character. The
// marker may stand in the Report only in Evidence marked untrusted, in path
// fields and in the fields that are project text by definition. It stands in
// no title, message, reason or Limitation message, and no trusted field
// needed the repair of the engine (the kit fails a test whose Report counts
// one). The Checks that need their tools are in hostile_names.docker.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Scenario } from "../testkit/docker.testutil.ts";
import { eventsFilePath } from "./event_file.testutil.ts";
import {
  assertMarkerInNoTrustedField,
  assertMarkerOnlyWhereItBelongs,
  assertOneLine,
  bidi,
  heading,
  hostileTitle,
  marker,
  projectCopy,
  rawOf,
} from "./hostile_names.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import { trustedFields } from "./trusted_fields.testutil.ts";

const manifestAnswer = {
  match: { cmd: "cat /work/node_modules/mocha/package.json" },
  stdout: '{"version":"11.7.0"}',
};

const testFile = "/work/test/add.test.js";

function eventLines(...events: Record<string, unknown>[]): string {
  return events.map((e) => JSON.stringify(e) + "\n").join("");
}

function named(title: string): Record<string, unknown> {
  return { file: testFile, title, fullTitle: title, suitePath: [heading] };
}

/** suiteScenario has the Suite print the events and end with exit. */
function suiteScenario(events: string, exit: number): Scenario {
  return {
    containers: [
      manifestAnswer,
      { match: { cmd: "mocha.js --reporter" }, exit },
      {
        match: { name: "events-c-0002" },
        files: { [eventsFilePath]: events },
      },
    ],
  };
}

/** skipped is a test that is not run: a test case of the Report, with its title. */
function skipped(title: string): Record<string, unknown>[] {
  return [
    { ev: "found", ...named(title) },
    {
      ev: "result",
      outcome: "skipped",
      duration: 0,
      err: null,
      ...named(title),
    },
    { ev: "end" },
  ];
}

function failing(title: string, message: string): Record<string, unknown>[] {
  return [
    { ev: "found", ...named(title) },
    {
      ev: "result",
      outcome: "failed",
      duration: 1,
      err: { name: "Error", message, stack: `Error: ${message}` },
      ...named(title),
    },
    { ev: "end" },
  ];
}

test("native Checks on hostile-names: the marker is in no title, message, reason or Limitation message", async (t) => {
  const dir = projectCopy(t);

  const r = await standInRun(
    t,
    ["test", dir],
    suiteScenario(eventLines(...skipped(hostileTitle)), 0),
  );

  const raw = rawOf(r.reportDir, r.stderr);
  // The project really was read: the Checks that look at names ran.
  const checks = new Set(raw.findings.map((f) => f.check_id));
  for (const id of [
    "artifacts.structured",
    "repository.gitlab-ci",
    "security.integrity",
  ]) {
    assert.ok(checks.has(id), `${id} gave no Finding\n${r.stderr}`);
  }
  assertMarkerInNoTrustedField(raw, r.stderr);
});

test("native Checks on hostile-names: the marker is in Evidence marked untrusted, in path fields and in test case titles, nowhere else", async (t) => {
  const dir = projectCopy(t);

  const r = await standInRun(
    t,
    ["test", dir],
    suiteScenario(eventLines(...skipped(hostileTitle)), 0),
  );

  const raw = rawOf(r.reportDir, r.stderr);
  assertMarkerOnlyWhereItBelongs(raw);
  // It is where it belongs, too: nothing is lost.
  assert.ok(
    raw.findings.some((f) => f.evidence.some((e) => e.text.includes(marker))),
    "no Evidence holds the marker",
  );
  assert.ok(
    raw.findings.some((f) => f.locations.some((l) => l.path.includes(marker))),
    "no path field holds the marker",
  );
  assert.ok(
    raw.test_cases.some((c) => c.full_title.includes(marker)),
    "no test case title holds the marker",
  );
  assert.ok(
    raw.services.some((s) => s.compose_service.includes(marker)),
    "no Service name holds the marker",
  );
});

test("tests.existing on hostile-names: a failing test with the marker in its title and its error is quoted in one Finding and nowhere else", async (t) => {
  const dir = projectCopy(t);
  const error = `boom ${heading}\n${marker}`;

  const r = await standInRun(
    t,
    ["test", dir],
    suiteScenario(eventLines(...failing(hostileTitle, error)), 1),
  );

  const raw = rawOf(r.reportDir, r.stderr);
  // The title and the message of the Finding quote the title and the start of
  // the error on one line (spec 21, ticket 13); no other trusted field has
  // the marker.
  const owners = new Set<string>();
  for (const f of trustedFields(raw)) {
    assertOneLine(f.where, f.text);
    if (f.text.includes(marker)) owners.add(f.where);
  }
  assert.deepEqual([...owners].sort(), [
    "tests.existing finding message",
    "tests.existing finding title",
  ]);
  const f = raw.findings.find((x) => x.rule_id === "test-failed");
  assert.ok(f, r.stderr);
  assert.ok(f.title.includes("``adds " + heading + " `tick` and more``"));
  assert.ok(f.evidence.some((e) => e.text.includes(marker)));
  assert.equal(raw.report_completeness.trusted_text_repaired, 0, r.stderr);
});

test("repository.dockerfile on hostile-names: a tool that fails and echoes project text over several lines gives a reason of one line", async (t) => {
  const dir = projectCopy(t);

  const r = await standInRun(t, ["test", dir, "--only", "repository"], {
    containers: [
      {
        match: { name: "hadolint-1" },
        exit: 125,
        stderr: `cannot read the file\n${heading}\n${marker} ${bidi}\n`,
      },
    ],
  });

  const raw = rawOf(r.reportDir, r.stderr);
  const dockerfile = raw.checks.find(
    (c) => c.check_id === "repository.dockerfile",
  );
  assert.equal(dockerfile?.reason_code, "tool_failed");
  assertOneLine("repository.dockerfile reason", dockerfile.reason ?? "");
  assert.equal(raw.report_completeness.trusted_text_repaired, 0, r.stderr);
});

test("repository.shell and repository.dockerfile on hostile-names: a tool message that echoes project text, with a line break, is one line in title and message", async (t) => {
  const dir = projectCopy(t);
  const echoed = `near ${heading}\n${marker} \`tick\` ${bidi}`;

  const r = await standInRun(t, ["test", dir, "--only", "repository"], {
    containers: [
      {
        match: { image: "shellcheck" },
        exit: 1,
        stdout: JSON.stringify({
          comments: [
            {
              file: `/snapshot/scripts/${marker}.sh`,
              line: 4,
              column: 6,
              level: "info",
              code: 2086,
              message: `Double quote to prevent globbing ${echoed}`,
            },
          ],
        }),
      },
      {
        match: { name: "hadolint-1" },
        exit: 1,
        stdout: JSON.stringify([
          {
            code: "DL3006",
            column: 1,
            file: "/snapshot/Dockerfile",
            level: "warning",
            line: 1,
            message: `Always tag the version of an image ${echoed}`,
          },
        ]),
      },
    ],
  });

  const raw = rawOf(r.reportDir, r.stderr);
  for (const id of ["repository.shell", "repository.dockerfile"]) {
    assert.ok(
      raw.findings.some((f) => f.check_id === id),
      `${id} gave no Finding\n${r.stderr}`,
    );
  }
  for (const f of trustedFields(raw)) {
    assertOneLine(f.where, f.text);
  }
  // The tool's own text, with its line break, is the Evidence.
  assert.ok(
    raw.findings.some((f) =>
      f.evidence.some((e) => e.text.includes("\\n" + marker)),
    ),
    "the tool's words are Evidence",
  );
  assert.equal(raw.report_completeness.trusted_text_repaired, 0, r.stderr);
});
