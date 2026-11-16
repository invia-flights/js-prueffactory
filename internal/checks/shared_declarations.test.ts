// What a contributor finds once: the ID of tests.existing, the limit of a Suite
// run and the helpers that more than one Check uses. A source that declares
// one of them a second time, or a Check that takes a helper from another
// Check, fails here and says where.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { suiteRunLimit, limitsOf } from "../limits/limits.ts";
import { millisecond, minute } from "../gocompat/time.ts";
import { testsExistingID } from "./names.ts";

const root = join(import.meta.dirname, "..", "..");

/** sources lists the program's own sources, tests and test kits left out. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "testdata" && e.name !== "node_modules") {
        out.push(...sources(p));
      }
    } else if (
      p.endsWith(".ts") &&
      !p.endsWith(".test.ts") &&
      !p.endsWith(".testutil.ts")
    ) {
      out.push(p);
    }
  }
  return out;
}

/** codeLines are the lines of a source that are no comment. */
function codeLines(file: string): string[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l));
}

const all = [
  ...sources(join(root, "internal")),
  ...sources(join(root, "cmd")),
  ...sources(join(root, "dev")),
];

test("the ID of tests.existing is declared once, in names.ts, and every other place imports it", () => {
  assert.equal(testsExistingID, "tests.existing");
  const declared = all
    .filter((f) =>
      codeLines(f).some((l) =>
        /\b(?:const|let|var)\s+\w+\s*(?::[^=]+)?=\s*["']tests\.existing["']/.test(
          l,
        ),
      ),
    )
    .map((f) => relative(root, f));
  assert.deepEqual(declared, [join("internal", "checks", "names.ts")]);
});

test("the limit of a Suite run is one function of the table of limits, and no source converts suiteRunMs itself", () => {
  assert.equal(suiteRunLimit(limitsOf()), 30n * minute);
  assert.equal(
    suiteRunLimit(limitsOf({ suiteRunMs: 1_234 })),
    1_234n * millisecond,
  );
  const readers = all
    .filter((f) => codeLines(f).some((l) => l.includes("suiteRunMs")))
    .map((f) => relative(root, f));
  assert.deepEqual(readers, [join("internal", "limits", "limits.ts")]);
});

test("version comparison and package names are in the lockfile module, and no Check takes them from another Check", () => {
  const shared = [
    "compareVersions",
    "splitVersion",
    "packageName",
    "entryName",
  ];
  const checks = sources(join(root, "internal", "checks"));
  const lockfile = join(root, "internal", "lockfile", "package_versions.ts");
  const text = readFileSync(lockfile, "utf8");
  // entryName is used inside the module only (Knip reports an unused
  // export), so the module may declare it without exporting it.
  for (const name of shared) {
    assert.match(text, new RegExp(`(?:export )?function ${name}\\(`), name);
  }
  const wrong = checks.flatMap((f) =>
    codeLines(f)
      .filter((l) => /^export (?:async )?function (\w+)\(/.test(l))
      .map((l) => /^export (?:async )?function (\w+)\(/.exec(l)?.[1] ?? "")
      .filter((n) => shared.includes(n))
      .map((n) => `${relative(root, f)} declares ${n}`),
  );
  assert.deepEqual(wrong, []);
});
