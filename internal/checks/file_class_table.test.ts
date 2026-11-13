// The table of File classes (spec 19, ticket 23): Build output is examined by
// security.secrets and quality.size and by no other Check.
import assert from "node:assert/strict";
import { test } from "node:test";

import { catalog } from "./catalog.ts";
import { examinesBuildOutput } from "./file_class_table.ts";

test("every Check of the Catalog has a row", () => {
  assert.deepEqual(
    Object.keys(examinesBuildOutput).toSorted(),
    catalog()
      .map((e) => e.id)
      .toSorted(),
  );
});

test("only security.secrets and quality.size examine Build output", () => {
  const examined = Object.entries(examinesBuildOutput)
    .filter(([, yes]) => yes)
    .map(([id]) => id)
    .toSorted();
  assert.deepEqual(examined, ["quality.size", "security.secrets"]);
});
