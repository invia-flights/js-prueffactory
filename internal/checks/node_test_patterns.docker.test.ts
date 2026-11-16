// The facts of node_test_patterns.test.ts, recorded with every Node major a
// project may run, the oldest included, in the pinned Node images (spec 17,
// ticket 11, finding T8). The reporters and the re-run command run there.
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import {
  nodeImage,
  SupportedNodeMajors,
  VariantDebian,
} from "../toolset/node.ts";
import { imageRef } from "../toolset/toolset.ts";
import {
  assertPatternFacts,
  probeFiles,
  probeFolder,
  type RunNode,
} from "./node_test_patterns.testutil.ts";

for (const major of SupportedNodeMajors) {
  test(`Node ${String(major)} in its image: no name pattern runs exactly one subtest`, (t) => {
    const img = nodeImage(major, VariantDebian);
    if (img === undefined) {
      throw new Error(`no Node ${String(major)} image`);
    }
    const run: RunNode = (dir, args) => {
      const r = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--network=none",
          "-v",
          `${dir}:/probe:ro`,
          "-w",
          "/probe",
          imageRef(img),
          "node",
          ...args,
        ],
        { encoding: "utf8" },
      );
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    const dir = probeFolder(t, probeFiles);

    assertPatternFacts(run, dir);
  });
}
