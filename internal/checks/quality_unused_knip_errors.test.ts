import assert from "node:assert/strict";
import { test } from "node:test";

import { configRole } from "./quality_suppressions.ts";
import { knipConfigNames } from "./knip_config_names.ts";
import { knipErrorText } from "./quality_unused_knip_errors.ts";
import { mochaKnipInput } from "./quality_unused.testutil.ts";

const none = new Uint8Array();

void test("every file name that Knip reads as its config has the Inventory role knip_config, at any depth", () => {
  assert.deepEqual(knipConfigNames, [
    "knip.json",
    "knip.jsonc",
    ".knip.json",
    ".knip.jsonc",
    "knip.ts",
    "knip.js",
    "knip.config.ts",
    "knip.config.js",
  ]);
  for (const name of knipConfigNames) {
    assert.equal(configRole(name), "knip_config", name);
    assert.equal(configRole(`packages/a/${name}`), "knip_config", name);
  }
  // Names that Knip does not read as its config are no config.
  for (const name of ["knip.config.mjs", "knip.yaml", "knip.json.bak"]) {
    assert.equal(configRole(name), "", name);
  }
});

void test("Knip's error line names the config file that failed to load, relative to the project", (t) => {
  const input = mochaKnipInput(t);
  const named = (stderr: string): string =>
    knipErrorText(input, Buffer.from(stderr), none).configFile;

  assert.equal(
    named(
      "ERROR: Error loading .mocharc.js (config boom)\nERROR: Please fix\n",
    ),
    ".mocharc.js",
  );
  // An absolute path in the container is made relative to the package folder.
  assert.equal(
    named("ERROR: Error loading /work/knip.js\nReason: boom\n"),
    "knip.js",
  );
  // A path outside the package, or one that is not a path to show, is a placeholder.
  assert.equal(
    named("ERROR: Error loading ../outside.js (x)\n"),
    "(path with unusual characters)",
  );
  assert.equal(
    named("ERROR: Error loading /etc/passwd\n"),
    "(path with unusual characters)",
  );
  assert.equal(
    named("ERROR: Error loading [a](https://x.example).js\n"),
    "(path with unusual characters)",
  );
  // Other errors name no file.
  assert.equal(named("ERROR: something else\n"), "");
  assert.equal(named("Error loading .mocharc.js\n"), "");
});

void test("the first error line is the line of the config file, then the first line that starts with error, then the first line with text, then the first line of stdout", (t) => {
  const input = mochaKnipInput(t);
  const line = (stderr: string, stdout = ""): string =>
    knipErrorText(input, Buffer.from(stderr), Buffer.from(stdout)).line;

  assert.equal(
    line("warn: first\nERROR: Error loading a.js (x)\n"),
    "`ERROR: Error loading a.js (x)`",
  );
  assert.equal(
    line("warn: first\n\nError: second\r\nthird\n"),
    "`Error: second`",
  );
  assert.equal(line("\n\n  warn: first\nthird\n"), "`warn: first`");
  assert.equal(line("", "\n\nnot a report\nmore\n"), "`not a report`");
  assert.equal(line("", ""), "");
});

void test("a line is cut at 300 bytes with its code span, and a backtick in it lengthens the delimiter", (t) => {
  const input = mochaKnipInput(t);
  const long = knipErrorText(
    input,
    Buffer.from("ERROR: " + "é".repeat(500) + "\n"),
    none,
  ).line;
  assert.ok(Buffer.byteLength(long) <= 300, String(Buffer.byteLength(long)));
  assert.ok(long.startsWith("`ERROR: éé") && long.endsWith("...`"), long);
  const ticks = knipErrorText(
    input,
    Buffer.from("ERROR: a `b` c\n"),
    none,
  ).line;
  assert.equal(ticks, "``ERROR: a `b` c``");
});
