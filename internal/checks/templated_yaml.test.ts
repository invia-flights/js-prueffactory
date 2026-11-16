// artifacts.structured on YAML files that are templates (spec 19, ticket 27,
// finding P16). A Jinja or Ansible template in a .yaml file is not a broken
// config file: a file that fails to parse at a template marker is the warning
// `templated-yaml` without a Gate, and the Limitation `templated_files_not_examined`
// names it. The skip of a `templates` folder applies only below a chart that
// repository.helm examines. The Check is native, so no Docker is involved;
// the project `templated-yaml` is read by internal/cli/templated_yaml.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Finding, Limitation } from "../resultset/types.ts";
import { impl, projectContext, runCheck, tree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { parseStructured } from "./structured_parse.ts";
import {
  errorLineHoldsMarker,
  holdsTemplateMarker,
  lineBounds,
} from "./templated_yaml.ts";

const structured = "artifacts.structured";

async function run(
  t: TestContext,
  files: Record<string, string>,
): Promise<Result> {
  const proj = tree(t, files);
  const context = projectContext(proj);
  const [applicability, reason] = impl(structured).applicability(proj, context);
  assert.equal(applicability, "applicable", reason);
  return runCheck(
    structured,
    new Input({
      project: proj,
      context,
      originalPath: proj.root,
      snapshotDir: proj.root,
    }),
  );
}

function byPath(r: Result): Map<string, Finding> {
  return new Map(
    (r.findings ?? []).map((f) => [f.locations[0]?.path ?? "", f]),
  );
}

function limitation(r: Result, code: string): Limitation | undefined {
  return r.limitations?.find((l) => l.reason_code === code);
}

test("a YAML file that fails at {% is a warning without a Gate, and the Limitation names it", async (t) => {
  const r = await run(t, {
    "deploy/app.yaml":
      "name: web\n{% if production %}\nreplicas: 3\n{% endif %}\n",
  });
  const f = byPath(r).get("deploy/app.yaml");
  assert.ok(f, JSON.stringify(r.findings));
  assert.deepEqual(
    [f.rule_id, f.severity, f.confidence, f.gate, f.in_test_data],
    ["templated-yaml", "warning", "suspected", false, false],
  );
  assert.equal(f.locations[0]?.start?.line, 2);
  const l = limitation(r, "templated_files_not_examined");
  assert.ok(l, JSON.stringify(r.limitations));
  assert.equal(l.check_id, structured);
  assert.match(l.message, /deploy\/app\.yaml/);
});

test("a YAML file that fails at an unquoted {{ is the same, a quoted one parses", async (t) => {
  const r = await run(t, {
    "ansible/site.yaml":
      "- hosts: all\n  tasks:\n    - name: install\n      debug:\n        msg: {{ package }}-{{ version }}\n",
    "ansible/quoted.yaml":
      '- hosts: all\n  tasks:\n    - name: install\n      debug:\n        msg: "{{ package }}-{{ version }}"\n',
    "ansible/single.yaml":
      "msg: '{{ package }}'\nnote: it's {{ x }} and more\n",
  });
  const found = byPath(r);
  assert.deepEqual([...found.keys()], ["ansible/site.yaml"]);
  for (const f of found.values()) {
    assert.deepEqual(
      [f.rule_id, f.severity, f.confidence, f.gate],
      ["templated-yaml", "warning", "suspected", false],
      f.locations[0]?.path,
    );
  }
  assert.ok(!found.has("ansible/quoted.yaml"));
  const l = limitation(r, "templated_files_not_examined");
  assert.ok(l);
  assert.match(l.message, /ansible\/site\.yaml/);
  assert.doesNotMatch(l.message, /quoted\.yaml/);
});

test("an error on a line without a marker stays invalid-yaml with its Gate, also when another line holds a marker", async (t) => {
  const r = await run(t, {
    // A quoted marker, a marker in a block scalar and a marker in a comment
    // are not the line of the error.
    "deploy/broken.yaml":
      'note: "{{ greeting }}"\ntext: |\n  {% if production %}\n  hello\nname: web\n  port: 80 # {{ x }}\n',
  });
  const f = byPath(r).get("deploy/broken.yaml");
  assert.ok(f, JSON.stringify(r.findings));
  assert.deepEqual(
    [f.rule_id, f.severity, f.confidence, f.gate],
    ["invalid-yaml", "error", "confirmed", true],
  );
  assert.equal(limitation(r, "templated_files_not_examined"), undefined);
});

test("a templated file in Test data is a note, in Documentation a warning", async (t) => {
  const r = await run(t, {
    "testdata/app.yaml": "{% if x %}\na: 1\n{% endif %}\n",
    "docs/app.yaml": "{% if x %}\na: 1\n{% endif %}\n",
  });
  const found = byPath(r);
  assert.deepEqual(
    [
      found.get("testdata/app.yaml")?.severity,
      found.get("testdata/app.yaml")?.gate,
      found.get("docs/app.yaml")?.severity,
      found.get("docs/app.yaml")?.gate,
    ],
    ["note", false, "warning", false],
  );
});

test("a templates folder that is not below a Chart.yaml is examined", async (t) => {
  const r = await run(t, {
    "config/templates/mail.yaml":
      "subject: Report\n{% if urgent %}\npriority: high\n{% endif %}\n",
    "config/templates/bad.yaml": "a:\n\t- b\n",
  });
  assert.deepEqual([...byPath(r)].map(([p, f]) => [p, f.rule_id]).sort(), [
    ["config/templates/bad.yaml", "invalid-yaml"],
    ["config/templates/mail.yaml", "templated-yaml"],
  ]);
  assert.equal(limitation(r, "helm_templates_skipped"), undefined);
});

test("the templates folder of a chart that repository.helm does not examine is examined", async (t) => {
  const r = await run(t, {
    // Test data and Build output charts are not linted or rendered.
    "testdata/charts/lib/Chart.yaml":
      "apiVersion: v2\nname: lib\nversion: 1.0.0\n",
    "testdata/charts/lib/templates/svc.yaml":
      "metadata:\n  name: {{ .Release.Name }}-{{ .Chart.Name }}\n",
    "dist/chart/Chart.yaml": "apiVersion: v2\nname: dist\nversion: 1.0.0\n",
    "dist/chart/templates/svc.yaml": "{% x %}\n",
    // A chart that it does examine: its templates stay skipped.
    "charts/web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\n",
    "charts/web/templates/d.yaml":
      "metadata:\n  name: {{ .Release.Name }}-{{ .Chart.Name }}\n",
  });
  assert.deepEqual(
    [...byPath(r).keys()],
    ["testdata/charts/lib/templates/svc.yaml"],
  );
  const helm = (r.limitations ?? []).filter(
    (l) => l.reason_code === "helm_templates_skipped",
  );
  assert.deepEqual(
    helm.map((l) => l.path),
    ["charts/web/templates"],
  );
  assert.match(helm[0]?.message ?? "", /repository\.helm covers them/);
});

test("the marker is looked for on the one line of the error", () => {
  const perr = (text: string) => parseStructured("a.yaml", Buffer.from(text));
  assert.equal(perr("a: 1\n{% if x %}\n")?.rule, "templated-yaml");
  // The line break of the error line, whatever its kind.
  assert.equal(perr("a: 1\r\n{% if x %}\r\n")?.rule, "templated-yaml");
  assert.equal(perr("a: 1\r{% if x %}\r")?.rule, "templated-yaml");
  assert.equal(perr("a: [\n{# x #}\n")?.rule, "invalid-yaml");
  assert.equal(perr("a: {{ b }} c\n")?.rule, "templated-yaml");
  assert.equal(perr("a: b # {{ x }}\n c: d\n")?.rule, "invalid-yaml");
  assert.equal(perr('a: "{{ b }}" c: [\n')?.rule, "invalid-yaml");
});

test("a 16 MiB file with a marker on every line and a marker in a block scalar stays linear", () => {
  const line = "key: {{ value }}-{{ other }}\n";
  const big = line
    .repeat(Math.ceil((16 << 20) / line.length))
    .slice(0, 16 << 20);
  const started = performance.now();
  const everyLine = parseStructured("a.yaml", Buffer.from(big));
  assert.equal(everyLine?.rule, "templated-yaml");
  assert.equal(everyLine.line, 1);

  // The error is the last line and holds no marker; every line above holds
  // one, inside a block scalar.
  const scalar =
    "text: |\n" + "  {% if x %} {{ y }}\n".repeat(800_000) + "bad:\n\t- x\n";
  const inScalar = parseStructured("a.yaml", Buffer.from(scalar));
  assert.equal(inScalar?.rule, "invalid-yaml");
  assert.ok(performance.now() - started < 30_000);
});

test("the line of the error is found with every YAML line break", () => {
  const text = (s: string) => Buffer.from(s);
  for (const brk of ["\n", "\r\n", "\r", "\u0085", " ", " "]) {
    const data = text(`a: 1${brk}{% if x %}${brk}b: 2${brk}`);
    assert.deepEqual(lineBounds(data, 1), [0, 4], JSON.stringify(brk));
    const [start, end] = lineBounds(data, 2) ?? [0, 0];
    assert.equal(data.subarray(start, end).toString(), "{% if x %}");
    assert.equal(errorLineHoldsMarker(data, 1), false);
    assert.equal(errorLineHoldsMarker(data, 2), true);
  }
  assert.equal(lineBounds(text("a\nb"), 3), null);
  assert.equal(lineBounds(text("a\nb"), 0), null);
  assert.deepEqual(lineBounds(text("a\nb"), 2), [2, 3]);
  assert.equal(errorLineHoldsMarker(text("{% x"), 2), false);
});

test("a {{ counts only outside quotes and comments, a {% anywhere", () => {
  const holds = (s: string) => holdsTemplateMarker(Buffer.from(s));
  for (const [line, want] of [
    ["msg: {{ a }}", true],
    ['msg: "{{ a }}"', false],
    ["msg: '{{ a }}'", false],
    ['msg: "say \\" {{ a }}"', false],
    ["msg: 'it''s {{ a }}'", false],
    ['msg: "{{ a }}" {{ b }}', true],
    ['- "x" {{ b }}', true],
    ["msg: it's {{ a }}", true],
    ["msg: x # {{ a }}", false],
    ["# {{ a }}", false],
    ["msg: x#{{ a }}", true],
    ['msg: "{% if x %}"', true],
    ["{ {x}} }", false],
    ["", false],
  ] as const) {
    assert.equal(holds(line), want, line);
  }
});
