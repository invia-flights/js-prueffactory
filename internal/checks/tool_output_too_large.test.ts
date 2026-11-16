// A tool that printed more than the Docker wrapper keeps (spec "Survive
// hostile input", ticket 17, finding D7): every Check that parses captured
// container output is handed a container result whose stream the parse reads
// is flagged as cut, and ends tool_error with the reason code
// tool_output_too_large, the reason "the tool printed more than 32 MiB" and
// the start of the output as artifacts. The same answer without the flag is
// read as before, and a flag on the stream that the Check does not parse
// changes nothing. The tools run as stood-in containers.
//
// Not in this table, because they read their result from a file copied out
// of the container and not from captured output: the test event file of
// tests.existing and the repeat runs (ticket 18 changes it to a copy), and
// the ones with a harness of their own in tool_output_too_large_*.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContainerSpec } from "../docker/driver.ts";
import type { InputFields } from "./input.ts";
import {
  type Answer,
  rawOf,
  run,
  runInPackage,
} from "./unreadable_output.testutil.ts";
import { maxRawOutputBytes } from "./tool_output.ts";
import { newShared } from "./shared.ts";

const fixedReason = "the tool printed more than 32 MiB";

interface Row {
  /** name labels the case; check is the Check's ID. */
  name?: string;
  check: string;
  /** inPackage runs the Check in the root package (Context C-0002). */
  inPackage: boolean;
  files: Record<string, string>;
  fields?: Partial<InputFields>;
  /** answer says what the container prints; cut says that the stream was cut. */
  answer: (spec: ContainerSpec, cut: boolean) => Answer;
  /** tool is how the reason names the tool; call is the artifacts' name. */
  tool: string;
  call: string;
  /** stream is the stream the Check parses; the other one is never flagged. */
  stream: "stdout" | "stderr";
  /** status is the Check's status; the default is tool_error. */
  status?: "tool_error" | "partial";
  /** skipOther leaves out the case of the stream that is not parsed. */
  skipOther?: boolean;
  /** withheld is true for gitleaks: the start of the output is not kept. */
  withheld?: boolean;
}

/** cutAnswer flags the stream of an answer as cut when cut is true. */
function flagged(a: Answer, stream: "stdout" | "stderr", cut: boolean): Answer {
  return cut
    ? {
        ...a,
        [stream === "stdout" ? "stdoutTruncated" : "stderrTruncated"]: true,
      }
    : a;
}

const pkg = {
  "package.json": '{"name":"x","version":"1.0.0"}',
  "index.js": "module.exports = 1;\n",
};
const typedPkg = {
  "package.json": '{"name":"x","version":"1.0.0"}',
  "src/a.ts": "export const a: number = 1;\n",
};
const lock = JSON.stringify({
  name: "x",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "x", version: "1.0.0", dependencies: { minimist: "1.2.5" } },
    "node_modules/minimist": {
      version: "1.2.5",
      resolved: "https://registry.npmjs.org/minimist/-/minimist-1.2.5.tgz",
      integrity: "sha512-AAAA",
    },
  },
});
const lockPkg = { ...pkg, "package-lock.json": lock };
const registryPkg = {
  "package.json":
    '{"name":"x","version":"1.0.0","dependencies":{"minimist":"1.2.5"}}',
  "package-lock.json": lock,
};
const chart = {
  "chart/Chart.yaml": "apiVersion: v2\nname: demo\nversion: 0.1.0\n",
  "chart/templates/cm.yaml":
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\n",
};
const workflow = {
  ".github/workflows/ci.yml":
    "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
};

const eslintGood = JSON.stringify({
  version: "10.0.0",
  exit_code: 0,
  command: ["node", "eslint"],
  config: {},
  groups: {},
  results: [],
  dropped_messages: 0,
  measures: [],
  measures_dropped: 0,
  measures_unreadable: 0,
});
const stdoutOf =
  (out: string, exitCode = 0) =>
  (_spec: ContainerSpec, cut: boolean): Answer =>
    flagged({ exitCode, stdout: out, stderr: "warning text" }, "stdout", cut);

const rows: Row[] = [
  {
    check: "repository.dockerfile",
    inPackage: false,
    files: { Dockerfile: "FROM node:24\n" },
    answer: stdoutOf(
      '[{"code":"DL3006","column":1,"file":"/snapshot/Dockerfile","level":"warning","line":1,"message":"Always tag the version of an image explicitly"}]',
    ),
    tool: "hadolint",
    call: "hadolint-1",
    stream: "stdout",
  },
  {
    check: "repository.shell",
    inPackage: false,
    files: { "run.sh": "#!/bin/sh\necho $1\n" },
    answer: stdoutOf('{"comments":[]}'),
    tool: "shellcheck",
    call: "shellcheck-sh-1",
    stream: "stdout",
  },
  {
    check: "api.lint",
    inPackage: false,
    files: {
      "openapi.yaml":
        'openapi: 3.0.3\ninfo:\n  title: Orders\n  version: "1.0.0"\npaths: {}\n',
    },
    answer: stdoutOf(
      '{"totals":{"errors":0,"warnings":0,"ignored":0},"version":"2.70.0","problems":[]}',
    ),
    tool: "redocly",
    call: "redocly-1",
    stream: "stdout",
  },
  {
    check: "schema.compile",
    inPackage: false,
    files: {
      "schema.json":
        '{"$schema":"http://json-schema.org/draft-07/schema#","type":"object"}',
    },
    answer: stdoutOf(
      '{"version":"8.20.0","schemas":[{"path":"schema.json","draft":"draft-07","lax":null,"strict":null,"remote":[]}]}',
    ),
    tool: "ajv",
    call: "schema-compile",
    stream: "stdout",
  },
  {
    check: "repository.kubernetes",
    name: "kubeconform",
    inPackage: false,
    files: {
      "deploy.yaml":
        "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n",
    },
    answer: stdoutOf(
      '{"resources":[{"filename":"/snapshot/deploy.yaml","kind":"Deployment","name":"web","version":"apps/v1","status":"statusValid","msg":""}]}',
    ),
    tool: "kubeconform",
    call: "kubeconform-1",
    stream: "stdout",
  },
  {
    check: "repository.kubernetes",
    name: "helm template",
    inPackage: false,
    files: chart,
    answer: (spec, cut) =>
      (spec.name ?? "").startsWith("helm-render")
        ? flagged(
            {
              stdout:
                "---\n# Source: demo/templates/cm.yaml\nkind: ConfigMap\n",
            },
            "stdout",
            cut,
          )
        : { stdout: '{"resources":[]}' },
    tool: "helm",
    call: "helm-render-1",
    stream: "stdout",
  },
  {
    check: "repository.github-actions",
    name: "actionlint",
    inPackage: false,
    files: workflow,
    answer: (spec, cut) =>
      spec.name === "actionlint-1"
        ? flagged({ stdout: "[]" }, "stdout", cut)
        : { stdout: "[]" },
    tool: "actionlint",
    call: "actionlint-1",
    stream: "stdout",
    status: "partial",
  },
  {
    check: "repository.github-actions",
    name: "zizmor",
    inPackage: false,
    files: workflow,
    answer: (spec, cut) =>
      spec.name === "zizmor-1"
        ? flagged({ stdout: "[]" }, "stdout", cut)
        : { stdout: "[]" },
    tool: "zizmor",
    call: "zizmor-1",
    stream: "stdout",
    status: "partial",
  },
  {
    check: "repository.compose",
    inPackage: false,
    files: { "compose.yaml": "services:\n  web:\n    image: nginx\n" },
    answer: (_spec, cut) => flagged({ stdout: "", stderr: "" }, "stderr", cut),
    tool: "docker compose",
    call: "compose-1",
    stream: "stderr",
  },
  {
    check: "repository.helm",
    name: "helm lint",
    inPackage: false,
    files: chart,
    answer: (spec, cut) =>
      (spec.cmd ?? [])[1] === "lint"
        ? flagged({ stdout: "" }, "stdout", cut)
        : {
            stdout: "---\n# Source: demo/templates/cm.yaml\nkind: ConfigMap\n",
          },
    tool: "helm",
    call: "helm-1",
    stream: "stdout",
    status: "partial",
  },
  {
    check: "repository.helm",
    name: "helm template failing",
    inPackage: false,
    files: chart,
    answer: (spec, cut) =>
      (spec.cmd ?? [])[1] === "lint"
        ? { stdout: "[INFO] Chart.yaml: icon is recommended\n" }
        : flagged({ exitCode: 1, stderr: "Error: boom" }, "stderr", cut),
    tool: "helm",
    call: "helm-render-1",
    stream: "stderr",
    status: "partial",
    skipOther: true,
  },
  {
    check: "syntax.parse",
    inPackage: true,
    files: pkg,
    answer: stdoutOf(
      '{"node_version":"v24.0.0","checked":1,"failures":[],"errors":[]}',
    ),
    tool: "node --check",
    call: "syntax",
    stream: "stdout",
  },
  ...[
    "lint.correctness",
    "deps.engines",
    "quality.metrics",
    "tests.smells",
  ].map((check): Row => ({
    check,
    inPackage: true,
    files: { ...pkg, "test/a.test.js": "it('x', () => {});\n" },
    fields: { shared: newShared() },
    answer: stdoutOf(eslintGood),
    tool: "ESLint",
    call: "eslint",
    stream: "stdout",
  })),
  {
    check: "lint.typed",
    inPackage: true,
    files: typedPkg,
    answer: stdoutOf(
      JSON.stringify([{ filePath: "/work/src/a.ts", messages: [] }]),
    ),
    tool: "ESLint",
    call: "typedlint",
    stream: "stdout",
  },
  {
    check: "quality.unused",
    inPackage: true,
    files: pkg,
    answer: stdoutOf('{"files":[],"issues":[]}'),
    tool: "Knip",
    call: "knip",
    stream: "stdout",
  },
  {
    check: "modules.cycles",
    inPackage: true,
    files: pkg,
    answer: stdoutOf(
      '{"version":"17.0.0","total_cruised":1,"violations":[],"unresolved":[],"edges":{}}',
    ),
    tool: "dependency-cruiser",
    call: "cruise",
    stream: "stdout",
  },
  {
    check: "quality.clones",
    inPackage: true,
    files: pkg,
    answer: stdoutOf(
      '{"version":"4.0.0","groups":[{"name":"source","files":1,"percentage":0,"duplicated_lines":0,"lines":2,"clones":[]},{"name":"test","files":0,"percentage":0,"duplicated_lines":0,"lines":0,"clones":[]}]}',
    ),
    tool: "jscpd",
    call: "clones",
    stream: "stdout",
  },
  {
    check: "types.javascript",
    inPackage: true,
    files: pkg,
    answer: stdoutOf(""),
    tool: "tsc",
    call: "tsc",
    stream: "stdout",
  },
  {
    check: "types.strictness",
    name: "tsc",
    inPackage: true,
    files: pkg,
    answer: (spec, cut) =>
      (spec.name ?? "").startsWith("strictness-strict")
        ? flagged({ exitCode: 0, stdout: "" }, "stdout", cut)
        : { exitCode: 0 },
    tool: "tsc6",
    call: "strictness-strict",
    stream: "stdout",
  },
  {
    check: "types.strictness",
    name: "type-coverage",
    inPackage: true,
    files: pkg,
    answer: (spec, cut) =>
      (spec.name ?? "").startsWith("coverage-source")
        ? flagged(
            {
              stdout:
                '{"succeeded":true,"correctCount":17,"percent":89.47,"percentString":"89.47","totalCount":19}',
            },
            "stdout",
            cut,
          )
        : {},
    tool: "type-coverage",
    call: "coverage-source",
    stream: "stdout",
  },
  {
    check: "security.secrets",
    inPackage: false,
    files: { "a.js": "var a = 1;\n" },
    fields: { snapshotTar: () => Promise.resolve() },
    answer: stdoutOf("[]"),
    tool: "gitleaks",
    call: "gitleaks",
    stream: "stdout",
    withheld: true,
  },
  {
    check: "security.dependencies",
    inPackage: true,
    files: lockPkg,
    fields: {
      advisoryVolume: "jspf-advisory",
      advisoryDate: new Date("2026-11-03T00:00:00Z"),
    },
    answer: stdoutOf(
      '{"results":[{"source":{"path":"/scan/package-lock.json","type":"lockfile"},"packages":[{"package":{"name":"minimist","version":"1.2.5","ecosystem":"npm"}}]}]}',
    ),
    tool: "osv-scanner",
    call: "osv",
    stream: "stdout",
  },
  {
    check: "security.patterns",
    name: "njsscan",
    inPackage: true,
    files: pkg,
    answer: stdoutOf(
      '{"errors":[],"njsscan_version":"0.4.3","nodejs":{},"templates":{},"version":"1.0"}',
      1,
    ),
    tool: "njsscan",
    call: "njsscan-c-0002",
    stream: "stdout",
  },
  {
    check: "security.patterns",
    name: "semgrep",
    inPackage: true,
    files: pkg,
    answer: (spec, cut) =>
      (spec.name ?? "").startsWith("semgrep")
        ? flagged(
            {
              stdout:
                '{"version":"1.0","results":[],"errors":[],"paths":{"scanned":[]}}',
            },
            "stdout",
            cut,
          )
        : {
            stdout:
              '{"errors":[],"njsscan_version":"0.4.3","nodejs":{},"templates":{},"version":"1.0"}',
          },
    tool: "semgrep",
    call: "semgrep-c-0002",
    stream: "stdout",
  },
  {
    check: "deps.tree",
    inPackage: true,
    files: pkg,
    answer: stdoutOf('{"name":"x"}'),
    tool: "npm ls",
    call: "npm-ls",
    stream: "stdout",
  },
  {
    check: "sbom.generate",
    inPackage: true,
    files: lockPkg,
    answer: stdoutOf(
      '{"bomFormat":"CycloneDX","specVersion":"1.5","components":[{"name":"minimist"}]}',
    ),
    tool: "npm sbom",
    call: "sbom",
    stream: "stdout",
  },
  ...["deps.outdated", "deps.deprecated"].map((check): Row => ({
    check,
    inPackage: true,
    files: registryPkg,
    answer: stdoutOf(
      '{"fetched_at":"2026-11-03T00:00:00.000Z","packages":[{"name":"minimist","registry":"registry.npmjs.org","status":"ok","latest":"1.2.5","latest_deprecated":"","versions":{"1.2.5":{"deprecated":"","published":"2020-03-12T00:00:00.000Z"}}}]}',
    ),
    tool: "the registry-data helper",
    call: "registry",
    stream: "stdout",
  })),
];

for (const row of rows) {
  const label =
    row.name === undefined ? row.check : `${row.check} (${row.name})`;
  test(`${label}: a ${row.stream} that the Docker wrapper cut ends the Check with tool_output_too_large and keeps the start of the output`, async (t) => {
    const runIt = row.inPackage ? runInPackage : run;
    const res = await runIt(
      t,
      row.check,
      row.files,
      (spec) => row.answer(spec, true),
      row.fields === undefined ? {} : fresh(row.fields),
    );
    assert.equal(res.status, row.status ?? "tool_error", res.reason ?? "");
    assert.equal(res.reasonCode, "tool_output_too_large", res.reason ?? "");
    assert.ok(
      (res.reason ?? "").includes(
        `The output of ${row.tool} could not be read: ${fixedReason}`,
      ),
      res.reason ?? "",
    );
    assert.deepEqual(
      (res.findings ?? []).filter((f) => f.gate),
      [],
      "a cut output is never a Gate",
    );
    const base = `artifacts/${row.check}/${row.inPackage ? "C-0002" : "C-0001"}/${row.call}`;
    if (row.withheld === true) {
      assert.deepEqual(res.artifacts ?? [], [], "no raw output is kept");
      assert.ok(
        (res.reason ?? "").includes("The raw output of gitleaks is not kept"),
        res.reason ?? "",
      );
      return;
    }
    const kept = (res.artifacts ?? []).find(
      (a) => a.path === `${base}.${row.stream}.txt`,
    );
    assert.ok(
      kept,
      `no ${base}.${row.stream}.txt in ${JSON.stringify((res.artifacts ?? []).map((a) => a.path))}`,
    );
    assert.equal(kept.maxBytes, maxRawOutputBytes);
    assert.ok((res.reason ?? "").includes(`${base}.${row.stream}.txt`));
    assert.notEqual(rawOf(res, `${base}.${row.stream}.txt`), undefined);
  });

  test(`${label}: the same output without the flag does not end with tool_output_too_large`, async (t) => {
    const runIt = row.inPackage ? runInPackage : run;
    const res = await runIt(
      t,
      row.check,
      row.files,
      (spec) => row.answer(spec, false),
      row.fields === undefined ? {} : fresh(row.fields),
    );
    assert.notEqual(res.reasonCode, "tool_output_too_large", res.reason ?? "");
  });

  const other = row.stream === "stdout" ? "stderr" : "stdout";
  if (row.skipOther !== true) {
    test(`${label}: a cut ${other} that the Check does not parse changes nothing`, async (t) => {
      const runIt = row.inPackage ? runInPackage : run;
      const res = await runIt(
        t,
        row.check,
        row.files,
        (spec) => flagged(row.answer(spec, false), other, true),
        row.fields === undefined ? {} : fresh(row.fields),
      );
      assert.notEqual(
        res.reasonCode,
        "tool_output_too_large",
        res.reason ?? "",
      );
    });
  }
}

/** fresh gives a Check that keeps a Shared store a new one for each run. */
function fresh(fields: Partial<InputFields>): Partial<InputFields> {
  return fields.shared === undefined
    ? fields
    : { ...fields, shared: newShared() };
}
