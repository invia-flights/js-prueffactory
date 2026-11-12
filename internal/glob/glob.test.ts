import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { expandBraces } from "../discovery/testfiles.ts";
import { isWorkspaceMember } from "../lockfile/workspaces.ts";
import { globMatch } from "./glob.ts";

// glob-before-shared-matcher.json holds what the two matchers that this one
// replaced answered (globMatch of the test file patterns in
// discovery/testfiles.ts and matchSegments of the `workspaces` patterns in
// lockfile/workspaces.ts), recorded from them on the same table of patterns
// and paths just before they were deleted (spec 15, ticket 07). Each entry
// lists the indexes of the paths that the pattern matched. The file stays as
// recorded.
interface Recorded {
  paths: string[];
  glob: Record<string, number[]>;
  braces: Record<string, number[]>;
  workspaces: { patterns: string[]; members: number[] }[];
}

const recorded = JSON.parse(
  readFileSync(
    new URL("./testdata/glob-before-shared-matcher.json", import.meta.url),
    "utf8",
  ),
) as Recorded;

function matching(pattern: string): number[] {
  const parts = pattern.split("/");
  return recorded.paths.flatMap((p, i) =>
    globMatch(parts, p.split("/")) ? [i] : [],
  );
}

function names(indexes: number[]): string[] {
  return indexes.map((i) => recorded.paths[i] ?? "?");
}

test("the table covers what a pattern can contain", () => {
  const all = Object.keys(recorded.glob);
  for (const part of ["**", "*", "?", "[", "\\", ".*", "/"]) {
    assert.ok(
      all.some((p) => p.includes(part)),
      part,
    );
  }
  assert.ok(Object.values(recorded.glob).some((m) => m.length > 0));
});

for (const [pattern, indexes] of Object.entries(recorded.glob)) {
  test(`pattern ${JSON.stringify(pattern)} matches the paths the old matchers matched`, () => {
    assert.deepEqual(names(matching(pattern)), names(indexes));
  });
}

for (const [pattern, indexes] of Object.entries(recorded.braces)) {
  test(`pattern ${pattern} after brace expansion matches the paths the old matchers matched`, () => {
    const found = new Set<number>();
    for (const expanded of expandBraces(pattern).patterns) {
      for (const i of matching(expanded)) found.add(i);
    }
    assert.deepEqual(names([...found].sort((a, b) => a - b)), names(indexes));
  });
}

for (const { patterns, members } of recorded.workspaces) {
  test(`workspaces ${JSON.stringify(patterns)} make the folders members that the old matcher made`, () => {
    const found = recorded.paths.flatMap((p, i) =>
      isWorkspaceMember(patterns, p) ? [i] : [],
    );
    assert.deepEqual(names(found), names(members));
  });
}

test("a pattern of 40 ** segments over a path of 60 segments answers at once", () => {
  const pattern = Array.from({ length: 40 }, () => ["**", "a"]).flat();
  const path = Array.from({ length: 60 }, () => "a");

  const start = performance.now();
  const fits = globMatch([...pattern, "zzz"], [...path, "zzz"]);
  const misses = globMatch([...pattern, "zzz"], [...path, "yyy"]);
  const ms = performance.now() - start;

  assert.equal(fits, true);
  assert.equal(misses, false);
  assert.ok(ms < 1_000, `${ms.toFixed(0)} ms`);
});
