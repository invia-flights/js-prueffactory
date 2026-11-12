import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

import { standInDocker } from "./docker.testutil.ts";

// The stand-in's call record is one write per call. A shell's printf writes in
// chunks of its stdio buffer (1 KiB on macOS), so a `docker create` line with
// its labels was cut in the middle by another call's record when calls ran in
// parallel, and a test that compared line lengths failed now and then.
test("parallel calls with long arguments leave whole records, each argument intact", async (t) => {
  const d = standInDocker(t);
  const long = "x".repeat(3_000);
  await Promise.all(
    Array.from(
      { length: 60 },
      (_, i) =>
        new Promise<void>((resolve) => {
          const p = spawn(d.exe, [
            "inspect",
            String(i),
            long,
            `end${String(i)}`,
          ]);
          p.on("close", () => {
            resolve();
          });
        }),
    ),
  );
  const unexpected = d.takeUnexpected();
  assert.equal(unexpected.length, 60);
  for (const c of unexpected) {
    assert.equal(c.length, 4);
    assert.equal(c[2], long);
    assert.equal(c[3], `end${c[1] ?? ""}`);
  }
  assert.equal(d.calls().length, 60);
});
