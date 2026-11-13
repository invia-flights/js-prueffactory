// Helper seam for the Mocha probe (spec 23, ticket 05; R5, T14): js/mocha-probe.js
// runs on a small project that the test writes, with the real Mocha, the
// development dependency of the repository, and the real reader
// (parseMochaProbe, then testFiles) reads what it printed. The probe runs in
// the package's container, where the project is mounted at /work; the test
// maps its temporary folder to that path in the probe's output, as the mount
// does. The Docker tests run the probe in the other Mocha majors.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { discover } from "../discovery/discovery.ts";
import { newRedactor } from "../redact/redact.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import {
  mochaDir,
  mochaProbeSource,
  runNode,
  type Ran,
} from "./mocha.testutil.ts";
import { parseMochaProbe } from "./test_files_probe.ts";

interface Probed {
  root: string;
  ran: Ran;
  /** stdout is the probe's output as the container's reader sees it. */
  stdout: string;
}

/** probe runs the probe in a project the way the Check does, in the package's folder. */
function probe(
  t: TestContext,
  project: Record<string, string>,
  args: readonly string[] = [],
  folder: string = mochaDir,
): Probed {
  const root = tempDir(t);
  writeFiles(root, {
    "package.json": `{ "name": "p", "private": true }\n`,
    ...project,
  });
  const helper = join(tempDir(t), "mocha-probe.js");
  writeFileSync(helper, mochaProbeSource);
  const ran = runNode(root, [helper, folder, ...args]);
  return { root, ran, stdout: ran.stdout.replaceAll(root, "/work") };
}

/** testFilesOf reads the probe's answer as the Check does. */
function testFilesOf(p: Probed) {
  const pkg = discover(p.root).packages.find((x) => x.path === ".");
  assert.ok(pkg);
  return parseMochaProbe(newRedactor(), Buffer.from(p.stdout)).testFiles(
    pkg,
    "scripts.test",
  );
}

const baseProject: Record<string, string> = {
  ".mocharc.json": JSON.stringify({
    spec: ["spec/**/*.spec.js"],
    ignore: ["spec/ignored.spec.js"],
    file: ["spec/first.js"],
    require: ["./setup.js"],
    recursive: true,
  }),
  // The probe resolves these files and never loads them.
  "setup.js": `throw new Error("the probe loaded a require file");\n`,
  "spec/first.js": `throw new Error("the probe loaded a file option");\n`,
  "spec/a.spec.js": `it("a", () => {});\n`,
  "spec/nested/b.spec.js": `it("b", () => {});\n`,
  "spec/broken.spec.js": `throw new Error("the probe loaded a spec file");\n`,
  "spec/ignored.spec.js": `it("ignored", () => {});\n`,
  "spec/helper.js": `module.exports = 1;\n`,
};

test("the reader gets the files of the config's spec list, its file and require options, and the file that throws on load", (t) => {
  const p = probe(t, baseProject);

  const got = testFilesOf(p);

  assert.equal(p.ran.status, 0, p.ran.stderr);
  assert.deepEqual(
    got.map((f) => `${f.kind} ${f.path}`),
    [
      "spec spec/a.spec.js",
      "spec spec/broken.spec.js",
      "spec spec/nested/b.spec.js",
      "file spec/first.js",
      "require setup.js",
    ],
  );
  for (const f of got) assert.equal(f.suite, "scripts.test");
});

test("a spec that the command line gives is added to the spec list of the config, as Mocha does", (t) => {
  const p = probe(t, baseProject, ["spec/helper.js"]);

  const got = testFilesOf(p);

  assert.deepEqual(
    got.filter((f) => f.kind === "spec").map((f) => f.path),
    [
      "spec/helper.js",
      "spec/a.spec.js",
      "spec/broken.spec.js",
      "spec/nested/b.spec.js",
    ],
  );
});

test("without a spec the probe asks for the test folder, and the extension option widens what it takes", (t) => {
  const p = probe(
    t,
    {
      "test/one.js": "x",
      "test/two.mjs": "x",
      "test/three.ts": "x",
      "test/sub/four.js": "x",
    },
    ["--extension", "js,ts"],
  );

  const got = testFilesOf(p);

  // `recursive` is off, so the files of test/sub are not reached.
  assert.deepEqual(
    got.map((f) => f.path),
    ["test/one.js", "test/three.ts"],
  );
});

test("whatever a config file prints does not hide the answer", (t) => {
  const p = probe(t, {
    ".mocharc.js": `console.log("config says hello");\nmodule.exports = { spec: ["spec/a.spec.js"] };\n`,
    "spec/a.spec.js": "x",
  });

  assert.match(p.stdout, /config says hello/);
  assert.deepEqual(
    testFilesOf(p).map((f) => f.path),
    ["spec/a.spec.js"],
  );
});

test("a spec that matches no file is an answer with no spec files", (t) => {
  const p = probe(t, { ".mocharc.json": `{ "spec": ["nothing/**/*.js"] }` });

  assert.deepEqual(testFilesOf(p), []);
  assert.match(p.stdout, /"noFiles":true/);
});

test("a config file that throws is a probe that says why", (t) => {
  const p = probe(t, {
    ".mocharc.js": `throw new Error("config exploded");\n`,
  });

  assert.equal(p.ran.status, 0, "the probe still answers");
  assert.throws(
    () => testFilesOf(p),
    (err: Error) =>
      err.message.startsWith("Mocha's option loader failed:") &&
      err.message.includes("config exploded"),
  );
});

test("a folder without Mocha's loader files is the no_loader answer", (t) => {
  const p = probe(t, {}, [], tempDir(t));

  assert.throws(
    () => testFilesOf(p),
    (err: Error) =>
      err.message.startsWith(
        "this version of Mocha has none of the loader files the probe expects:",
      ),
  );
});
