import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { copyProject } from "./realrun.testutil.ts";
import { standInRun } from "./standin_run.testutil.ts";

// Seam A with the stand-in docker (spec 25, ticket 09, finding D15): the names
// of containers, volumes and networks, the limits and the environment flags
// that a Run with a Service hands to `docker`. The expected text was recorded
// before the driver and the Service code shared their functions for names,
// limit clamps and environment names; a later change of them must leave every
// line as it is. Per call the line is cut before the image digest, the
// Run ID is replaced and the labels that differ per Run (host, pid, deadline)
// are dropped.

const recorded = new URL("testdata/docker_record_service.txt", import.meta.url);

function normalized(lines: readonly string[], runID: string): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (!/^(create|volume create|network create) /.test(line)) {
      continue;
    }
    const cut = line.split("@sha256:")[0] ?? line;
    out.push(
      cut
        .split(runID)
        .join("<run>")
        .replace(/@@jspf-end-[0-9a-f]+@@/g, "@@jspf-end-<random>@@")
        .replace(
          / --label js-prueffactory\.(?:host|pid|deadline|pid-start)=\S+/g,
          "",
        ),
    );
  }
  return out.sort();
}

test("a Run with a Service names its containers and volumes and limits them as recorded", async (t) => {
  const original = copyProject(t, "node-test-service");
  const r = await standInRun(
    t,
    ["test", original, "--only", "tests.existing"],
    {},
  );
  const got = normalized(r.docker.lines(), r.runID).join("\n") + "\n";
  assert.equal(got, readFileSync(recorded, "utf8"));
});
