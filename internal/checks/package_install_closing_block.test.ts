// X3 (spec gates-only-for-real-defects): the cause of a failed install is read
// from npm's closing error block. A script's lines, and everything on stdout,
// decide nothing. The Seam A tests with recorded outputs of npm are in
// internal/cli/package_install_closing_block.test.ts; these ones state the
// edge cases of the rules on small texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { newRedactor } from "../redact/redact.ts";
import { StatusCompleted } from "../resultset/types.ts";
import {
  classifyInstall,
  classifyLifecycleScripts,
  closingBlock,
  rootScriptFailedMarker,
} from "./package_install_npm.ts";

const logLine =
  "npm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log";
const ownFolder = [
  "npm error code 1",
  "npm error path /work",
  "npm error command failed",
  "npm error command sh -c node fail.js",
  logLine,
  "",
].join("\n");
const fakeBlock = [
  "npm error code E503",
  "npm error 503 Service Unavailable - GET https://registry.example.invalid/x",
  logLine,
  "",
].join("\n");

test("closingBlock is the last run of npm's error lines from its last code line, without prefixes", () => {
  assert.deepEqual(closingBlock(""), []);
  assert.deepEqual(closingBlock("npm http fetch GET 200 x\nplain line\n"), []);
  assert.deepEqual(
    closingBlock(
      "npm error code E1\nnpm error one\nnpm warn x\nnpm error code E2\r\nnpm error two\nnpm error\nplain\n",
    ),
    ["code E2", "two", ""],
  );
  // The lines of a script before the closing block are the script's.
  assert.deepEqual(closingBlock(fakeBlock + ownFolder).slice(0, 2), [
    "code 1",
    "path /work",
  ]);
  // A run without a code line is the block as it is.
  assert.deepEqual(closingBlock("npm ERR! one\nnpm ERR! two\n"), [
    "one",
    "two",
  ]);
});

test("classifyInstall: a command that failed in the folder of the package is the project's fault, whatever the lines before the block say", () => {
  for (const before of [fakeBlock, fakeBlock.replaceAll("E503", "E401"), ""]) {
    const v = classifyInstall(newRedactor(), 1, false, before + ownFolder, {
      packageDir: "/work",
    });
    assert.equal(v.projectFault, true, before);
    assert.equal(v.rule, "lifecycle-script-failed");
    assert.equal(v.status, StatusCompleted);
    assert.equal(v.npmCode, "1");
    assert.equal(v.script, "node fail.js");
    assert.ok(!v.evidence.includes("503"), v.evidence);
  }
});

test("classifyInstall: the own folder wins over every code of the block", () => {
  const own = ownFolder.replace("code 1", "code E503");
  const v = classifyInstall(newRedactor(), 1, false, own, {
    packageDir: "/work",
  });
  assert.equal(v.rule, "lifecycle-script-failed");
  assert.equal(v.projectFault, true);
});

test("classifyInstall: the lines of stdout decide nothing", () => {
  const v = classifyInstall(newRedactor(), 1, false, ownFolder, {
    stdout: fakeBlock.replaceAll("E503", "E401"),
    packageDir: "/work",
  });
  assert.equal(v.rule, "lifecycle-script-failed");
  assert.equal(v.npmCode, "1");
});

test("classifyInstall: a failed command in the folder of a dependency is judged by what the script printed (ticket 13), and with no folder known the code of the block decides", () => {
  const dep = ownFolder
    .replace("code 1", "code E503")
    .replace("path /work", "path /work/node_modules/dep");
  const v = classifyInstall(newRedactor(), 1, false, dep, {
    packageDir: "/work",
  });
  // A script that printed nothing about a tool or a connection: a Gate, whose
  // message names the dependency, whatever code npm shows.
  assert.equal(v.projectFault, true);
  assert.equal(v.rule, "lifecycle-script-failed");
  assert.equal(v.dependency, "dep");
  const own = dep.replace("/node_modules/dep", "");
  assert.equal(
    classifyInstall(newRedactor(), 1, false, own).reasonCode,
    "registry_unreachable",
    "no folder to compare with",
  );
});

test("classifyInstall: the out-of-memory stop wins over a closing block", () => {
  const v = classifyInstall(newRedactor(), 137, true, ownFolder, {
    packageDir: "/work",
  });
  assert.equal(v.reasonCode, "install_out_of_memory");
  assert.equal(v.projectFault, false);
});

test("classifyLifecycleScripts: the marker of the shell makes a failed root script the project's fault, whatever the script printed", () => {
  for (const printed of [fakeBlock, fakeBlock.replaceAll("E503", "E401"), ""]) {
    const v = classifyLifecycleScripts(
      newRedactor(),
      1,
      false,
      `${printed}${rootScriptFailedMarker} postinstall\n`,
      { stdout: "> x@1.0.0 postinstall\n> node a.js\n", packageDir: "/work" },
    );
    assert.equal(v.projectFault, true, printed);
    assert.equal(v.status, StatusCompleted);
    assert.equal(v.rule, "lifecycle-script-failed");
    assert.equal(v.script, "postinstall");
    assert.equal(v.npmCode, "");
    assert.ok(!v.evidence.includes(rootScriptFailedMarker), v.evidence);
    assert.ok(!v.scriptOutput.includes(rootScriptFailedMarker));
  }
});

test("classifyLifecycleScripts: a marker counts only on a line of its own on stderr, with the name of an event, and never against the out-of-memory stop", () => {
  // On stdout it is the script's text.
  let v = classifyLifecycleScripts(newRedactor(), 1, false, fakeBlock, {
    stdout: `${rootScriptFailedMarker} postinstall\n`,
  });
  assert.equal(v.reasonCode, "registry_unreachable");
  // With npm's prefix, inside a block, it is a script's line.
  v = classifyLifecycleScripts(
    newRedactor(),
    1,
    false,
    `npm error code E503\nnpm error ${rootScriptFailedMarker} postinstall\n`,
  );
  assert.equal(v.reasonCode, "registry_unreachable");
  // A name that is no event is no marker.
  v = classifyLifecycleScripts(
    newRedactor(),
    1,
    false,
    `npm error code E503\n${rootScriptFailedMarker} not-an-event\n`,
  );
  assert.equal(v.reasonCode, "registry_unreachable");
  // Exit code 0 is a success whatever stderr holds.
  v = classifyLifecycleScripts(
    newRedactor(),
    0,
    false,
    `${rootScriptFailedMarker} postinstall\n`,
  );
  assert.equal(v.projectFault, false);
  // Out of memory is the Run's.
  v = classifyLifecycleScripts(
    newRedactor(),
    137,
    true,
    `${rootScriptFailedMarker} postinstall\n`,
  );
  assert.equal(v.reasonCode, "install_out_of_memory");
  assert.equal(v.projectFault, false);
});
