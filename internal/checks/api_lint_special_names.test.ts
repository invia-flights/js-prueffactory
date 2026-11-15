// api.lint and a file whose name has a glob character or a comma (spec 19,
// ticket 22, finding P17), without Docker. Redocly expands an argument that
// has glob characters, so `api[v1].yaml` beside `apiv.yaml` makes it lint
// `apiv.yaml` (seen with the pinned version, see the ticket). The Check
// gives Redocly a link with a plain name in the tree of links to the
// Snapshot, and the Findings still name the file that was committed.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContainerSpec } from "../docker/driver.ts";
import type { Answer } from "./unreadable_output.testutil.ts";
import { run } from "./unreadable_output.testutil.ts";

/** description is a complete OpenAPI file whose title says which file it is. */
function description(title: string, json = false): string {
  if (json) {
    return `{"openapi":"3.0.3","info":{"title":"${title}","version":"1"},"paths":{}}`;
  }
  return `openapi: 3.0.3\ninfo:\n  title: ${title}\n  version: '1'\npaths: {}\n`;
}

/** fragment is an OpenAPI 3.0 file without paths, which api.lint lints as a copy. */
function fragment(title: string): string {
  return `openapi: 3.0.3\ninfo:\n  title: ${title}\n  version: '1'\n`;
}

/** problem is one Redocly problem at a line of the file it was given, which its source reference names. */
function problem(rule: string, line: number, ref: string): string {
  return `{"ruleId":"${rule}","severity":"error","message":"${rule} here","location":[{"source":{"ref":${JSON.stringify(ref)}},"start":{"line":${String(line)},"col":1}}]}`;
}

function report(...problems: string[]): string {
  return `{"totals":{"errors":1,"warnings":0,"ignored":0},"version":"2.70.0","problems":[${problems.join(",")}]}`;
}

/** lintOf is the file name a Redocly container was asked to lint. */
function lintOf(spec: ContainerSpec): string | undefined {
  const cmd = spec.cmd ?? [];
  return cmd[0] === "lint" ? cmd[cmd.length - 1] : undefined;
}

function textOf(spec: ContainerSpec, path: string): string | undefined {
  const f = (spec.files ?? []).find((x) => x.path === path);
  return f === undefined ? undefined : Buffer.from(f.content).toString();
}

/** titleOf is the title of the description a container was given as a copy. */
function titleOf(spec: ContainerSpec): string {
  for (const f of spec.files ?? []) {
    const m = /"?title"?: ?"?([A-Za-z]+)/.exec(
      Buffer.from(f.content).toString(),
    );
    if (m?.[1] !== undefined && f.path.startsWith("/fragments/")) {
      return m[1];
    }
  }
  return "";
}

/**
 * answerByContent makes the stood-in Redocly report one problem at line 2,
 * with the title of the description it was given as the rule: what the
 * Report names then shows which file Redocly read.
 */
function answerByContent(specs: ContainerSpec[]) {
  return (spec: ContainerSpec): Answer => {
    specs.push(spec);
    if (lintOf(spec) === undefined) {
      return {};
    }
    return {
      exitCode: 1,
      stdout: report(problem("rule-" + titleOf(spec), 2, lintOf(spec) ?? "")),
    };
  };
}

const glob = /[*?[\]{},]/;

const names = [
  "api[v1].yaml",
  "api[v1.yaml",
  "api]v1.yaml",
  "orders*.yaml",
  "orders?.yaml",
  "api{v1}.yaml",
  "{a,b}.yaml",
  "api,v1.yaml",
  "api{.json",
  "[!x]*.yml",
];

for (const name of names) {
  test(`Redocly gets a plain name for ${name} and the Finding names the committed file and line`, async (t) => {
    const specs: ContainerSpec[] = [];
    const path = "docs/api/" + name;
    const res = await run(
      t,
      "api.lint",
      { [path]: description("Mine", name.endsWith(".json")) },
      answerByContent(specs),
    );

    assert.deepEqual([res.status, res.reasonCode ?? ""], ["completed", ""]);
    const lints = specs.filter((s) => lintOf(s) !== undefined);
    assert.equal(lints.length, 1);
    const [lint] = lints;
    assert.ok(lint);
    const given = lintOf(lint) ?? "";
    assert.ok(!glob.test(given), `Redocly was given ${given}`);
    assert.ok(!given.startsWith("-"), given);
    assert.equal(
      given.slice(given.lastIndexOf(".")),
      name.slice(name.lastIndexOf(".")),
    );
    // The plain name sits where the file is, in the tree of links to the
    // Snapshot, so that its relative references resolve.
    assert.equal(lint.workDir, "/fragments/docs/api");
    assert.equal(
      textOf(lint, "/fragments/docs/api/" + given),
      description("Mine", name.endsWith(".json")),
    );
    assert.deepEqual(
      specs.filter((s) => lintOf(s) === undefined).map((s) => s.cmd),
      [["-as", "/snapshot/.", "/fragments/"]],
    );

    const found = (res.findings ?? []).map((f) => [
      f.rule_id,
      f.locations[0]?.path,
      f.locations[0]?.start?.line,
      f.gate,
    ]);
    assert.deepEqual(found, [["rule-Mine", path, 2, false]]);
    // No name of the container's tree is shown.
    assert.ok(!JSON.stringify(res).includes(given), given);
  });
}

test("two files whose names differ only in a glob character get two plain names and each Finding names its own file", async (t) => {
  const specs: ContainerSpec[] = [];
  const res = await run(
    t,
    "api.lint",
    {
      "orders*.yaml": description("Star"),
      "orders?.yaml": description("Question"),
      "orders[1].yaml": description("Bracket"),
      "orders1.yaml": description("One"),
    },
    answerByContent(specs),
  );

  const lints = specs.filter((s) => lintOf(s) !== undefined);
  const given = lints.map((s) => lintOf(s));
  assert.equal(new Set(given).size, 4, given.join(" "));
  const found = (res.findings ?? [])
    .map((f) => [f.rule_id, f.locations[0]?.path])
    .sort();
  assert.deepEqual(found, [
    // A file with an ordinary name is linted in place, so the stood-in
    // Redocly has no copy to read a title from.
    ["rule-", "orders1.yaml"],
    ["rule-Bracket", "orders[1].yaml"],
    ["rule-Question", "orders?.yaml"],
    ["rule-Star", "orders*.yaml"],
  ]);
});

test("a plain name never replaces a file of the project that has that name", async (t) => {
  const specs: ContainerSpec[] = [];
  // The name that the Check would take first is a file of the project.
  const first = new Set<string>();
  await run(t, "api.lint", { "a[1].yaml": description("Probe") }, (spec) => {
    specs.push(spec);
    const f = lintOf(spec);
    if (f !== undefined) {
      first.add(f);
    }
    return {};
  });
  const [taken] = [...first];
  assert.ok(taken);

  specs.length = 0;
  const res = await run(
    t,
    "api.lint",
    {
      "a[1].yaml": description("Special"),
      [taken]: description("Taken"),
    },
    answerByContent(specs),
  );
  const names = specs.flatMap((s) => lintOf(s) ?? []);
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, 2);
  const found = (res.findings ?? [])
    .map((f) => [f.rule_id, f.locations[0]?.path])
    .sort();
  assert.deepEqual(found, [
    ["rule-", taken],
    ["rule-Special", "a[1].yaml"],
  ]);
});

test("a special name that is a fragment is linted as the copy with an empty paths map under the plain name", async (t) => {
  const specs: ContainerSpec[] = [];
  const res = await run(
    t,
    "api.lint",
    { "api/v[1].yaml": fragment("Template") },
    answerByContent(specs),
  );
  const [lint] = specs.filter((s) => lintOf(s) !== undefined);
  assert.ok(lint);
  const given = lintOf(lint) ?? "";
  assert.ok(!glob.test(given), given);
  assert.equal(
    textOf(lint, "/fragments/api/" + given),
    fragment("Template") + "paths: {}\n",
  );
  assert.deepEqual(
    (res.findings ?? []).map((f) => [f.locations[0]?.path, f.rule_id]),
    [["api/v[1].yaml", "rule-Template"]],
  );
  assert.deepEqual(
    (res.limitations ?? []).map((l) => [l.reason_code, l.path]),
    [["openapi_fragment", "api/v[1].yaml"]],
  );
});

test("a file with an ordinary name is still given to Redocly under its own name in the Snapshot", async (t) => {
  const specs: ContainerSpec[] = [];
  await run(
    t,
    "api.lint",
    {
      "api/orders v2 (copy).yaml": description("Spaces"),
      "api/orders_v2-1.json": description("Plain", true),
    },
    answerByContent(specs),
  );
  const lints = specs.filter((s) => lintOf(s) !== undefined);
  assert.deepEqual(lints.map((s) => lintOf(s)).sort(), [
    "orders v2 (copy).yaml",
    "orders_v2-1.json",
  ]);
  for (const s of lints) {
    assert.equal(s.workDir, "/snapshot/api");
  }
  assert.equal(specs.length, 2, "no tree of links is made");
});

test("a plain name that cannot be placed because the tree of links failed is a failed file, named by its committed path", async (t) => {
  const res = await run(
    t,
    "api.lint",
    { "x[1].yaml": description("A"), "ok.yaml": description("B") },
    (spec) =>
      lintOf(spec) === undefined
        ? { exitCode: 1, stderr: "cp: no space left on device" }
        : { stdout: report() },
  );
  assert.equal(res.status, "partial");
  assert.equal(res.reasonCode, "check_could_not_run_on_some_files");
  assert.match(res.reason ?? "", /x\[1\]\.yaml/);
  assert.match(res.reason ?? "", /no space left on device/);
});
