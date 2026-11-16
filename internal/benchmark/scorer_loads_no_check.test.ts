// Seam B stays light: loading the scorer or the writer must not load a Check
// module. A Check module registers itself in the Catalog and reads its helper
// files when it is loaded, so a scorer that imported one would load the whole
// Catalog with every renderer and would make a later import of the scorer by a
// Check a cycle. The only module of internal/checks that the scorer may load
// is names.ts, which has no imports.
//
// The test loads each entry in a child process whose module hooks list every
// module that Node resolved, as cmd/js-prueffactory/main.process.test.ts does
// for the Node version guard.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { tempDir } from "../testkit/fs.testutil.ts";

const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url));

/** loadedBy lists the modules Node loaded to import the entry, as paths relative to internal/. */
function loadedBy(t: Parameters<typeof tempDir>[0], entry: string): string[] {
  const dir = tempDir(t);
  const log = join(dir, "resolved.log");
  const hooks = join(dir, "hooks.mjs");
  writeFileSync(
    hooks,
    `import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    appendFileSync(${JSON.stringify(log)}, r.url + "\\n");
    return r;
  },
});
`,
  );
  const ran = spawnSync(
    process.execPath,
    ["--import", hooks, "--eval", `await import(${JSON.stringify(entry)})`],
    {
      encoding: "utf8",
      // V8 coverage of a short child would only add files to the coverage run.
      env: { PATH: process.env.PATH ?? "", NODE_V8_COVERAGE: "" },
    },
  );
  assert.equal(ran.status, 0, ran.stderr);
  const internal = here("../");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("file://"))
    .map((l) => fileURLToPath(l))
    .filter((p) => p.startsWith(internal))
    .map((p) => p.slice(internal.length));
}

for (const entry of [
  "internal/benchmark/benchmark.ts",
  "internal/benchmark/score.ts",
  "internal/benchmark/indicators.ts",
  "internal/benchmark/parts.ts",
  "internal/writer/writer.ts",
]) {
  test(`importing ${entry} loads no Check module but names.ts`, (t) => {
    const loaded = loadedBy(t, here("../../" + entry));

    assert.ok(
      loaded.some((p) => p.startsWith("benchmark/") || p.startsWith("writer/")),
      `the child loaded nothing of the entry: ${loaded.join(" ")}`,
    );
    assert.deepEqual(
      loaded.filter((p) => p.startsWith("checks/") && p !== "checks/names.ts"),
      [],
      "a Check module was loaded",
    );
  });
}

test("the scorer does load names.ts, so that the test above can fail", (t) => {
  const loaded = loadedBy(t, here("./benchmark.ts"));
  assert.ok(loaded.includes("checks/names.ts"), loaded.join(" "));
});
