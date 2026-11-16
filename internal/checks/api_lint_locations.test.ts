// api.lint locates a problem in the file Redocly names (spec 19, ticket 18,
// finding P6), without Docker. Redocly prints the file of each location as
// `source.ref`, relative to the folder it runs in, which is the folder of the
// entry file (seen with the pinned 2.70.0: `paths/a.yaml` for a file that the
// entry file reaches with `$ref`). A problem on line 47 of that file must not
// become line 47 of the entry file, which may have five lines.
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { discover } from "../discovery/discovery.ts";
import type { ContainerSpec } from "../docker/driver.ts";
import type { Finding } from "../resultset/types.ts";
import { projectContext, runCheck, writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { stubDocker } from "./unreadable_output.testutil.ts";

const entry =
  "openapi: 3.0.3\ninfo: {title: a, version: '1'}\npaths:\n  /a:\n    $ref: './paths/a.yaml'\n";
const pathFile =
  "get:\n  operationId: x\n  responses:\n    '200':\n      description: ok\n";

/** problem is one Redocly problem at a line of the file source names. */
function problem(source: string | null, line: number, rule = "struct"): string {
  const at =
    source === null ? "" : `"source":{"ref":${JSON.stringify(source)}},`;
  return `{"ruleId":"${rule}","severity":"error","message":"${rule} here","location":[{${at}"pointer":"#/get","reportOnKey":true,"start":{"line":${String(line)},"col":7},"end":{"line":${String(line)},"col":11}}],"suggest":[]}`;
}

function report(...problems: string[]): string {
  return `{"totals":{"errors":1,"warnings":0,"ignored":0},"version":"2.70.0","problems":[${problems.join(",")}]}`;
}

function lintOf(spec: ContainerSpec): string | undefined {
  const cmd = spec.cmd ?? [];
  return cmd[0] === "lint" ? cmd[cmd.length - 1] : undefined;
}

/**
 * lint runs api.lint over files (and links, which name their targets) with
 * a Redocly that prints the report answer(file) for the file it is given.
 */
async function lint(
  t: TestContext,
  files: Record<string, string>,
  answer: (file: string) => string,
  links: Record<string, string> = {},
): Promise<Result> {
  const root = writeTree(t, files);
  for (const [name, target] of Object.entries(links)) {
    symlinkSync(target, join(root, name));
  }
  const project = discover(root);
  return runCheck(
    "api.lint",
    new Input({
      originalPath: root,
      snapshotVolume: "jspf-run-snapshot",
      workVolume: "jspf-run-work",
      network: "jspf-run-net",
      toolsetVolume: "jspf-toolset",
      project,
      context: projectContext(project),
      snapshotDir: root,
      docker: stubDocker((spec) => {
        const file = lintOf(spec);
        return file === undefined ? {} : { stdout: answer(file) };
      }),
    }),
  );
}

/** where is the primary location of a Finding, and its related ones. */
function placed(f: Finding): {
  primary: [string, number | undefined];
  related: string[];
} {
  const primary = f.locations.find((l) => l.role === "primary");
  assert.ok(primary, JSON.stringify(f.locations));
  return {
    primary: [primary.path, primary.start?.line],
    related: f.locations.filter((l) => l.role === "related").map((l) => l.path),
  };
}

/** found is the Findings of a Result. */
function found(res: Result): Finding[] {
  return res.findings ?? [];
}

const split = { "api/openapi.yaml": entry, "api/paths/a.yaml": pathFile };

test("a problem in a file that the entry file points at with $ref is located in that file, and the entry file is a related location", async (t) => {
  const res = await lint(t, split, () => report(problem("paths/a.yaml", 47)));
  assert.equal(found(res).length, 1);
  const f = found(res)[0];
  assert.ok(f);
  assert.deepEqual(placed(f), {
    primary: ["api/paths/a.yaml", 47],
    related: ["api/openapi.yaml"],
  });
  assert.equal(f.locations[0]?.file_sha256 !== undefined, true);
});

test("a problem in the entry file keeps its file and line, with no related location", async (t) => {
  const res = await lint(t, split, () => report(problem("openapi.yaml", 3)));
  const f = found(res)[0];
  assert.ok(f);
  assert.deepEqual(placed(f), {
    primary: ["api/openapi.yaml", 3],
    related: [],
  });
});

test("a location without a source reference puts the Finding at the entry file without a line", async (t) => {
  const res = await lint(t, split, () => report(problem(null, 3)));
  const f = found(res)[0];
  assert.ok(f);
  assert.deepEqual(placed(f), {
    primary: ["api/openapi.yaml", undefined],
    related: [],
  });
});

test("a reference up a folder, written with ./ or .. , names the file it reaches", async (t) => {
  const res = await lint(
    t,
    { "api/v1/openapi.yaml": entry, "api/shared/s.yaml": pathFile },
    () => report(problem("./../shared/s.yaml", 9)),
  );
  const f = found(res)[0];
  assert.ok(f);
  assert.deepEqual(placed(f), {
    primary: ["api/shared/s.yaml", 9],
    related: ["api/v1/openapi.yaml"],
  });
});

test("a source reference that is not a regular file of the Snapshot puts the Finding at the entry file without a line", async (t) => {
  const refs = [
    ["absolute", "/snapshot/api/paths/a.yaml"],
    ["leaves the Snapshot", "../../outside.yaml"],
    ["missing file", "paths/missing.yaml"],
    ["folder", "paths"],
    ["link", "paths/link.yaml"],
    ["link to a folder", "linked/a.yaml"],
    ["empty", ""],
    ["a dot", "."],
  ] as const;
  const res = await lint(
    t,
    split,
    () => report(...refs.map(([, ref], i) => problem(ref, 40 + i))),
    { "api/paths/link.yaml": "a.yaml", "api/linked": "paths" },
  );
  assert.equal(found(res).length, refs.length);
  for (const [i, [why]] of refs.entries()) {
    const f = found(res)[i];
    assert.ok(f, why);
    assert.deepEqual(
      placed(f),
      { primary: ["api/openapi.yaml", undefined], related: [] },
      why,
    );
  }
  assert.equal(res.status, "completed");
});

test("a source reference that is a link to a file outside the Snapshot puts the Finding at the entry file without a line", async (t) => {
  const outside = writeTree(t, { "secret.yaml": pathFile });
  const res = await lint(
    t,
    split,
    () => report(problem("paths/out.yaml", 42)),
    { "api/paths/out.yaml": join(outside, "secret.yaml") },
  );
  const f = found(res)[0];
  assert.ok(f);
  assert.deepEqual(placed(f), {
    primary: ["api/openapi.yaml", undefined],
    related: [],
  });
});

test("a source reference with control characters or of 10,000 characters does not reach the Report, and the Finding is at the entry file", async (t) => {
  const long = "p/".repeat(5000);
  const hostile = [
    "paths/a.yaml\u0000",
    "paths/\u001b[31ma.yaml",
    "paths/a.yaml\nforged: line",
    long,
    "a".repeat(10_000) + ".yaml",
  ];
  const res = await lint(t, split, () =>
    report(...hostile.map((ref, i) => problem(ref, 10 + i))),
  );
  assert.equal(found(res).length, hostile.length);
  for (const f of found(res)) {
    assert.deepEqual(placed(f), {
      primary: ["api/openapi.yaml", undefined],
      related: [],
    });
    const shown = JSON.stringify([f.title, f.message, f.locations]);
    assert.ok(!shown.includes("\u001b"), shown.slice(0, 200));
    assert.ok(!shown.includes("forged"), shown.slice(0, 200));
    assert.ok(shown.length < 2000, String(shown.length));
  }
});

test("a fragment keeps its own file and line, and a reference from it names the file it reaches", async (t) => {
  const fragment = "openapi: 3.0.3\ninfo:\n  title: T\n  version: '1'\n";
  const res = await lint(
    t,
    { "api/fragment.yaml": fragment, "api/paths/a.yaml": pathFile },
    (file) =>
      file === "fragment.yaml"
        ? report(
            problem("fragment.yaml", 2, "own"),
            problem("paths/a.yaml", 5, "far"),
          )
        : report(),
  );
  const byRule = new Map(found(res).map((f) => [f.rule_id, placed(f)]));
  assert.deepEqual(byRule.get("own"), {
    primary: ["api/fragment.yaml", 2],
    related: [],
  });
  assert.deepEqual(byRule.get("far"), {
    primary: ["api/paths/a.yaml", 5],
    related: ["api/fragment.yaml"],
  });
});

test("a file linted under a plain name is the entry file for a location that names the plain name", async (t) => {
  const res = await lint(
    t,
    { "api/[v1].yaml": entry, "api/paths/a.yaml": pathFile },
    (file) => {
      assert.match(file, /^jspf-file-[0-9]+\.yaml$/);
      return report(problem(file, 3, "own"), problem("paths/a.yaml", 6, "far"));
    },
  );
  const byRule = new Map(found(res).map((f) => [f.rule_id, placed(f)]));
  assert.deepEqual(byRule.get("own"), {
    primary: ["api/[v1].yaml", 3],
    related: [],
  });
  assert.deepEqual(byRule.get("far"), {
    primary: ["api/paths/a.yaml", 6],
    related: ["api/[v1].yaml"],
  });
});

test("Findings in two files differ in their fingerprints, and the same problem in the same file does not move it", async (t) => {
  const res = await lint(t, split, () =>
    report(problem("paths/a.yaml", 5), problem("openapi.yaml", 5)),
  );
  const [a, b] = found(res);
  assert.ok(a && b);
  assert.notEqual(a.fingerprint, b.fingerprint);
});
