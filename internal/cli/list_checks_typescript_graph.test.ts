// Seam A without Docker (spec checks-find-what-they-say, ticket 11, finding
// Q5): modules.cycles examines a package of TypeScript files. A package that
// holds only `.ts` files, which Node runs directly, was "not applicable" with
// the words "no JavaScript files in Source code".
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applicabilityAt,
  listChecksJSON,
  projectWith,
} from "./listchecks.testutil.ts";

void test("a package that holds only TypeScript files is a package modules.cycles examines", async (t) => {
  for (const file of ["server.ts", "server.mts", "server.cts", "ui.tsx"]) {
    const dir = projectWith(t, {
      "package.json": '{"name":"ts-only","version":"1.0.0"}',
      [`src/${file}`]: "export const answer: number = 42;\n",
    });

    const l = await listChecksJSON(t, dir, "--format", "json");

    const [applicability, reason] = applicabilityAt(
      l,
      "modules.cycles",
      "package",
    );
    assert.equal(applicability, "applicable", `${file}: ${reason}`);
  }
});

void test("a package without JavaScript or TypeScript files is still not applicable, and the reason says both", async (t) => {
  const dir = projectWith(t, {
    "package.json": '{"name":"empty","version":"1.0.0"}',
    "README.md": "# nothing to cruise\n",
  });

  const l = await listChecksJSON(t, dir, "--format", "json");

  const [applicability, reason] = applicabilityAt(
    l,
    "modules.cycles",
    "package",
  );
  assert.equal(applicability, "not_applicable");
  assert.equal(
    reason,
    "the package has no JavaScript or TypeScript files in Source code or Test code",
  );
});
