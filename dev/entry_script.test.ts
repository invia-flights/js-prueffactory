// The development commands (dev/*/main.ts) start only when Node runs them as
// the entry script. `import.meta.main` does that on Node 24.2 and newer, but
// it is undefined on Node 24.0 and 24.1, which `engines` accepts: there a
// command would exit 0 and do nothing, and reportcheck would call every
// report valid. isEntryScript works on every Node 24.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { tempDir, writeFiles } from "../internal/testkit/fs.testutil.ts";
import { isEntryScript } from "./entry_script.ts";

const here = import.meta.dirname;

test("isEntryScript: a module is the entry script when argv[1] names its file", (t) => {
  const dir = tempDir(t);
  writeFiles(dir, { "a.ts": "", "b.ts": "" });
  const a = join(dir, "a.ts");
  const b = join(dir, "b.ts");
  const url = pathToFileURL(a).href;
  assert.equal(isEntryScript(url, a), true);
  assert.equal(isEntryScript(url, b), false);
  assert.equal(isEntryScript(url, undefined), false);
  assert.equal(isEntryScript(url, join(dir, "gone.ts")), false);
  const link = join(dir, "link.ts");
  symlinkSync(a, link);
  assert.equal(isEntryScript(url, link), true);
});

test("isEntryScript: a module that another script imports is not the entry script", (t) => {
  const dir = tempDir(t);
  const helper = JSON.stringify(join(here, "entry_script.ts"));
  const check = `isEntryScript(import.meta.url, process.argv[1])`;
  writeFiles(dir, {
    "lib.ts": `import { isEntryScript } from ${helper};\nexport const imported = ${check};\n`,
    "main.ts": `import { isEntryScript } from ${helper};\nimport { imported } from "./lib.ts";\nconsole.log("lib", imported, "main", ${check});\n`,
  });
  const run = spawnSync(process.execPath, [join(dir, "main.ts")], {
    encoding: "utf8",
  });
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "lib false main true\n");
});

const badArguments: Record<string, string[]> = {
  pack: ["-no-such-flag"],
  reportcheck: ["-no-such-flag"],
  toolsetupdate: ["-no-such-flag"],
  toolsettest: [], // no glob is a usage error
};

for (const [command, args] of Object.entries(badArguments)) {
  test(`dev/${command}/main.ts starts when node runs it`, () => {
    // A usage error proves that the command ran: a command that did not start
    // would exit 0 without a word.
    const run = spawnSync(
      process.execPath,
      [join(here, command, "main.ts"), ...args],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 2, run.stderr);
    assert.notEqual(run.stderr, "");
  });
}
