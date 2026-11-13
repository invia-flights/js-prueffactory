// Helper seam of the re-run command of a node:test test (spec 17, ticket 11,
// finding T8): which `--test-name-pattern` runs which tests, with the Node
// that runs these tests (24 and 26 in CI). The Docker test of the same name
// records it for the oldest Node major.
import { test } from "node:test";

import {
  assertPatternFacts,
  probeFiles,
  probeFolder,
  runHostNode,
} from "./node_test_patterns.testutil.ts";

test("no name pattern runs exactly one subtest, and the top level test and the describe block are addressed by name", (t) => {
  const dir = probeFolder(t, probeFiles);

  assertPatternFacts(runHostNode, dir);
});
