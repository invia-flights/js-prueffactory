// The README rows of lint.correctness and quality.metrics name the file
// extensions the two Checks read (spec 22, ticket 19, finding L14): a user who
// misses Findings for `.ts` files learns from the row why. The test asks each
// Check which of a list of extensions it applies to, and compares the answer
// with the extensions its row names.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { Applicable } from "../resultset/types.ts";
import { impl, packageContext, tree } from "./checks.testutil.ts";

const readme = readFileSync(
  join(import.meta.dirname, "..", "..", "README.md"),
  "utf8",
);

/** namedExtensions are the extensions in backticks in the README row of a Check, sorted. */
function namedExtensions(id: string): string[] {
  const row = readme
    .split("\n")
    .find((line) => line.startsWith(`| \`${id}\` |`));
  assert.ok(row, `README has no row for ${id}`);
  return [...row.matchAll(/`(\.[a-z0-9]{1,8})`/g)]
    .map((m) => m[1] ?? "")
    .sort();
}

/** probe is every extension of a source file that a user may expect a linter to read. */
const probe = [
  ".js",
  ".cjs",
  ".mjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  ".vue",
  ".svelte",
  ".json",
  ".es6",
];

for (const id of ["lint.correctness", "quality.metrics"]) {
  test(`${id} applies to exactly the extensions its README row names`, (t) => {
    const read: string[] = [];
    for (const ext of probe) {
      // One file at a time, so that each answer belongs to one extension.
      const alone = tree(t, {
        "package.json": "{}",
        [`src/file${ext}`]: "export {};\n",
      });
      const [applicability] = impl(id).applicability(
        alone,
        packageContext(alone, "."),
      );
      if (applicability === Applicable) {
        read.push(ext);
      }
    }

    assert.deepEqual(read.sort(), namedExtensions(id));
  });
}
