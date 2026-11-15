// The installed command, started as a process: the launcher, the process
// wiring and main together.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { usageText } from "../../internal/cli/usage_text.testutil.ts";

const command = fileURLToPath(
  new URL("../../bin/js-prueffactory.js", import.meta.url),
);

const cases: {
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number;
}[] = [
  ...[["help"], ["-h"], ["--help"], ["help", "test"]].map((args) => ({
    args,
    stdout: usageText,
    stderr: "",
    exitCode: 0,
  })),
  {
    args: [],
    stdout: "",
    stderr: "js-prueffactory: no command given\n" + usageText,
    exitCode: 3,
  },
];

for (const want of cases) {
  test(`the command prints the usage text: ${want.args.join(" ") || "(no arguments)"}`, () => {
    const got = spawnSync(process.execPath, [command, ...want.args], {
      encoding: "utf8",
    });
    assert.equal(got.status, want.exitCode);
    assert.equal(got.stdout, want.stdout);
    assert.equal(got.stderr, want.stderr);
  });
}
