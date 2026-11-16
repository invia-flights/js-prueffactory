// Spec 25, ticket 18 (findings D15 and E15): the Snapshot copy of the project,
// its .env included, is on the host until the Run's cleanup removes it. When
// the removal fails, stderr names the folder that was left, once; the exit
// code and the Report are those of a Run that cleaned up.
import assert from "node:assert/strict";
import { chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../testkit/fs.testutil.ts";
import { copyProject } from "./realrun.testutil.ts";
import { standInRun, type StandInRun } from "./standin_run.testutil.ts";

// A folder that nobody may write to cannot lose its entries. The test runs
// as a user for whom that holds; root ignores the mode.
const asRoot = process.getuid?.() === 0;

test(
  "a Snapshot copy that cannot be removed is named on stderr and changes neither exit code nor Report",
  {
    skip: asRoot ? "root can remove a folder that nobody may write to" : false,
  },
  async (t) => {
    const original = copyProject(t, "typed-js-handlers");
    const tmp = tempDir(t);
    let sealed = "";
    // Once the Snapshot is streamed, a folder of the copy loses its write bit:
    // its files cannot be removed. The Run reads the copy, so it is not hurt.
    const seal = (): void => {
      for (const entry of readdirSync(tmp, {
        recursive: true,
        encoding: "utf8",
      })) {
        const path = join(tmp, entry);
        if (entry.endsWith(join("snapshot", "src"))) {
          chmodSync(path, 0o500);
          sealed = path;
        }
      }
    };
    // The folder is writable again before the kit removes the temporary
    // folder of the test, which is why this is no after hook.
    let r: StandInRun;
    try {
      r = await standInRun(
        t,
        ["test", original, "--only", "package.manifest"],
        {},
        {
          env: { TMPDIR: tmp },
          onStderrLine: (line) => {
            if (sealed === "" && line.includes("streaming the Snapshot")) {
              seal();
            }
          },
        },
      );
    } finally {
      if (sealed !== "") chmodSync(sealed, 0o755);
    }

    assert.notEqual(sealed, "", "the copy was not found");
    const left = readdirSync(tmp);
    assert.equal(left.length, 1, left.join(", "));
    const warnings = r.stderr
      .split("\n")
      .filter((l) => l.includes("could not remove the temporary folder"));
    assert.equal(warnings.length, 1, r.stderr);
    assert.match(
      warnings[0] ?? "",
      new RegExp(
        `^\\S+ warning: could not remove the temporary folder \\S*${left[0] ?? ""}: `,
      ),
    );
    // The Report and the exit code are those of a Run that cleaned up.
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.report.run.status, "completed");
  },
);
