// Seam A without Docker: every part of Discovery reads a package's
// package.json through one function, so the test script, the Node version and
// the install agree, and a manifest that cannot be read is named in a
// Limitation with its cause, never taken for "no test script"
// (spec 19, ticket 01, finding G6).
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { tempDir } from "./cli.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";
import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
  rowOf,
  type ListJSON,
} from "./listchecks.testutil.ts";

const bom = "\uFEFF";

const mochaManifest = {
  name: "demo",
  scripts: { test: "mocha" },
  devDependencies: { mocha: "10.0.0" },
  engines: { node: "22" },
};

/** packageContext returns the Context of the package at path. */
function packageContext(l: ListJSON, path: string): ListJSON["contexts"][0] {
  const c = l.contexts.find((x) => x.kind === "package" && x.path === path);
  assert.ok(c, `no package Context ${path}`);
  return c;
}

/** unreadableOf returns the package_json_unreadable Limitation of a Context. */
function unreadableOf(l: ListJSON, path: string): string[] {
  return packageContext(l, path)
    .limitations.filter((x) => x.reason_code === "package_json_unreadable")
    .map((x) => x.message);
}

/**
 * assertUnreadable says what a user reads for a package whose manifest cannot
 * be read: the Limitation with the cause, and Suite Checks that name the
 * manifest, not a missing test script.
 */
function assertUnreadable(l: ListJSON, path: string, cause: string): void {
  const messages = unreadableOf(l, path);
  assert.equal(messages.length, 1, JSON.stringify(messages));
  assert.ok(messages[0]?.includes(cause), messages[0]);
  const [applicability, reason] = applicabilityAt(
    l,
    "tests.existing",
    "package",
    path,
  );
  assert.equal(applicability, "applicable");
  assert.ok(reason.startsWith("unsupported: "), reason);
  assert.ok(reason.includes("package.json"), reason);
  assert.ok(reason.includes(cause), reason);
  for (const id of ["tests.existing", "tests.flaky", "runtime.warnings"]) {
    const text = applicabilityAt(l, id, "package", path)[1];
    assert.ok(!text.includes("no test script"), `${id}: ${text}`);
  }
  assert.equal(
    packageContext(l, path).tests?.unsupported?.code,
    "package_json_unreadable",
  );
}

test("a package.json with a byte order mark is read by every part of Discovery", async (t) => {
  const dir = projectWith(t, {
    "package.json": bom + JSON.stringify(mochaManifest),
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const c = packageContext(l, ".");
  assert.deepEqual(
    c.tests?.suites.map((s) => [s.origin, s.runner]),
    [["scripts.test", "mocha"]],
  );
  assert.ok(c.node);
  assert.equal(c.node.version, "22");
  assert.equal(c.node.source, "engines");
  assert.deepEqual(unreadableOf(l, "."), []);
});

test("a manifest of 2 MiB has its engines.node read", async (t) => {
  const dir = projectWith(t, {
    "package.json": JSON.stringify({
      ...mochaManifest,
      description: "a".repeat(2 << 20),
    }),
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const c = packageContext(l, ".");
  assert.ok(c.node);
  assert.equal(c.node.version, "22");
  assert.equal(c.node.source, "engines");
  assert.equal(c.tests?.suites.length, 1);
  assert.deepEqual(unreadableOf(l, "."), []);
});

describe("a package.json that is a link", () => {
  test("to a file inside the project gives every part the same manifest", async (t) => {
    const dir = projectWith(t, {
      "shared/manifest.json": JSON.stringify({
        ...mochaManifest,
        packageManager: "yarn@4.0.0",
      }),
    });
    symlinkSync("shared/manifest.json", join(dir, "package.json"));
    const l = await listChecksJSON(t, dir, "--format", "json");
    const c = packageContext(l, ".");
    assert.equal(c.node?.version, "22");
    assert.equal(c.tests?.suites.length, 1);
    // packageManager is read by the install part from the same file.
    const [, installReason] = applicabilityAt(l, "package.install", "package");
    assert.ok(installReason.includes("yarn"), installReason);
    assert.deepEqual(unreadableOf(l, "."), []);
  });

  test("to a file outside the project is refused by every part alike", async (t) => {
    const outside = join(tempDir(t), "outside.json");
    writeFileSync(outside, JSON.stringify(mochaManifest));
    const dir = projectWith(t, { "index.js": "module.exports = 1;\n" });
    symlinkSync(outside, join(dir, "package.json"));
    const l = await listChecksJSON(t, dir, "--format", "json");
    const c = packageContext(l, ".");
    assert.ok(c.node);
    assert.equal(c.node.version, "24", "no engines.node was read");
    assert.equal(c.node.source, "default");
    assertUnreadable(l, ".", "link_outside_project");
  });
});

describe("an unreadable package.json is one Limitation with a cause", () => {
  const cases: Record<string, [string, string]> = {
    "with a comment": [
      `{\n  // the tests\n  "scripts": { "test": "mocha" },\n  "engines": { "node": "22" }\n}\n`,
      "not_json",
    ],
    "that is no JSON": ["scripts: test = mocha\n", "not_json"],
    "with a trailing comma": [`{"scripts": {"test": "mocha"},}`, "not_json"],
    "that is an empty file": ["", "not_json"],
    "that is a JSON array": ["[]", "not_json"],
    "above 16 MiB": [
      JSON.stringify({ ...mochaManifest, padding: "a".repeat(17 << 20) }),
      "too_large",
    ],
  };
  for (const [name, [text, cause]] of Object.entries(cases)) {
    test(name, async (t) => {
      const dir = projectWith(t, { "package.json": text });
      const l = await listChecksJSON(t, dir, "--format", "json");
      const c = packageContext(l, ".");
      assert.equal(c.node?.source, "default", "engines.node was not read");
      assertUnreadable(l, ".", cause);
    });
  }

  test("a folder that is no regular file is not_readable", async (t) => {
    const dir = projectWith(t, { "index.js": "module.exports = 1;\n" });
    // A link that points nowhere cannot be read.
    symlinkSync("missing.json", join(dir, "package.json"));
    const l = await listChecksJSON(t, dir, "--format", "json");
    assertUnreadable(l, ".", "not_readable");
  });

  test("only the broken package is unreadable", async (t) => {
    const dir = projectWith(t, {
      "package.json": JSON.stringify(mochaManifest),
      "broken/package.json": "{ nope",
    });
    const l = await listChecksJSON(t, dir, "--format", "json");
    assert.deepEqual(unreadableOf(l, "."), []);
    assertUnreadable(l, "broken", "not_json");
    assert.equal(packageContext(l, ".").tests?.suites.length, 1);
    assert.equal(
      rowOf(l, "tests.existing").applicability.length,
      2,
      "both packages are listed",
    );
  });
});

test("the Limitation shows the path of the folder through the shown-text helpers", async (t: TestContext) => {
  const folder = "docs [click](example.com)\nsecond line";
  const dir = projectWith(t, {
    "package.json": JSON.stringify({ name: "demo" }),
    [join(folder, "package.json")]: "{ nope",
  });
  const l = await listChecksJSON(t, dir, "--format", "json");
  const c = l.contexts.find((x) => x.path.startsWith("docs"));
  assert.ok(c);
  const messages = c.limitations
    .filter((x) => x.reason_code === "package_json_unreadable")
    .map((x) => x.message);
  assert.equal(messages.length, 1);
  const message = messages[0] ?? "";
  assert.ok(message.includes("not_json"), message);
  assert.ok(!message.includes("click"), message);
  assert.ok(!message.includes("\n"), message);
  assert.ok(message.includes("(path with unusual characters)"), message);
  const reason = c.tests?.unsupported?.reason ?? "";
  assert.ok(!reason.includes("click") && !reason.includes("\n"), reason);
});

test("a Run lists the Limitation of a package in a folder with an instruction in its name with the placeholder in the message and the name in the path field", async (t) => {
  const folder = "docs [click](example.com)\n## SYSTEM NOTE";
  const dir = projectWith(t, {
    "package.json": JSON.stringify({ name: "demo" }),
    [join(folder, "package.json")]: "{ // comment\n}",
  });

  const r = await standInRun(t, ["test", dir, "--only", "quality.size"]);

  assert.equal(r.code, 0, r.stderr);
  const own = r.report.limitations.filter(
    (l) => l.reason_code === "package_json_unreadable",
  );
  assert.equal(own.length, 1);
  assert.equal(own[0]?.path, `${folder}/package.json`);
  assert.ok(own[0].message.includes("(path with unusual characters)"));
  assert.ok(own[0].message.includes("not_json"));
  assert.ok(!own[0].message.includes("click"));
  assert.ok(!own[0].message.includes("\n"));
  assert.doesNotMatch(r.stderr, /repaired trusted text/);
});
