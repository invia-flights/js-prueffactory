// Helper seam for syntax.parse (spec 23, ticket 05; R5, T14): the helper
// js/syntax-parse.js runs under the host's Node on files that the test
// prepares, and the Check's own reader reads what it printed. The helper
// needs nothing but Node. Its output shape and each of its limits are pinned
// here; the Docker tests run it in the package's own Node image.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";

import type {
  ContainerResult,
  ContainerSpec,
  Driver,
} from "../docker/driver.ts";
import { tempDir, writeFiles } from "../testkit/fs.testutil.ts";
import { discover } from "../discovery/discovery.ts";
import { packageContext, runCheck, writeTree } from "./checks.testutil.ts";
import { Input, type Result } from "./input.ts";
import { runNode } from "./mocha.testutil.ts";

const helperSource = readFileSync(
  new URL("js/syntax-parse.js", import.meta.url),
);

interface Failure {
  path: string;
  line: number;
  column: number;
  rule: string;
  message: string;
  output: string;
}

interface Document {
  node_version: string;
  checked: number;
  failures: Failure[];
  errors: { path: string; message: string }[];
}

/**
 * Limits shortens the limits of the helper's `node --check` calls for a test:
 * a preload wraps spawnSync, records the options the helper passed and then
 * replaces the time limit (of a file named stuck.js only) or the buffer limit
 * by the given one. The record
 * is how a test pins the real limits without waiting a minute or writing
 * 16 MiB.
 */
interface Limits {
  timeout?: number;
  maxBuffer?: number;
}

const preloadSource = `
const cp = require("node:child_process");
const fs = require("node:fs");
const real = cp.spawnSync;
cp.spawnSync = function (file, args, options) {
  fs.appendFileSync(process.env.JSPF_TEST_RECORD, JSON.stringify({ args: args.slice(0, -1), options }) + "\\n");
  const o = { ...options };
  // The shorter time limit is for the file that never ends only: the others
  // keep the helper's own limit, whatever the speed of the machine.
  if (process.env.JSPF_TEST_TIMEOUT && /[\\\\/]stuck\\.js$/.test(String(args[args.length - 1]))) o.timeout = Number(process.env.JSPF_TEST_TIMEOUT);
  if (process.env.JSPF_TEST_MAXBUFFER) o.maxBuffer = Number(process.env.JSPF_TEST_MAXBUFFER);
  return real.call(this, file, args, o);
};
`;

/**
 * withoutCoverage keeps V8 coverage out of the helper and so out of its
 * `node --check` children. Node hands NODE_V8_COVERAGE on to a child Node
 * even when the environment of the spawn leaves it out; an empty value is
 * the one that switches it off. A child that the helper kills for a limit
 * would otherwise leave a zero-byte coverage file, which makes
 * `npm run test:coverage` exit 1 with "coverage file is empty".
 */
function withoutCoverage(env: Record<string, string>): void {
  env.NODE_V8_COVERAGE = "";
}

interface Prepared {
  /** run runs the helper over the files (paths relative to the root). */
  run(
    files: string[],
    limits?: Limits,
  ): { document: Document; raw: string; options: unknown[] };
  root: string;
}

function prepare(
  t: TestContext,
  project: Record<string, string>,
  prefix = "",
): Prepared {
  const root = tempDir(t);
  writeFiles(root, project);
  const tools = tempDir(t);
  writeFileSync(join(tools, "syntax-parse.js"), helperSource);
  writeFileSync(join(tools, "preload.cjs"), preloadSource);
  return {
    root,
    run(files, limits = {}) {
      writeFileSync(
        join(tools, "input.json"),
        JSON.stringify({
          root,
          display_prefix: prefix,
          files: files.map((path) => ({ path })),
        }),
      );
      const record = join(tools, "record.jsonl");
      writeFileSync(record, "");
      const env: Record<string, string> = { JSPF_TEST_RECORD: record };
      if (limits.timeout !== undefined)
        env.JSPF_TEST_TIMEOUT = String(limits.timeout);
      if (limits.maxBuffer !== undefined)
        env.JSPF_TEST_MAXBUFFER = String(limits.maxBuffer);
      if (limits.timeout !== undefined || limits.maxBuffer !== undefined)
        withoutCoverage(env);
      const ran = runNode(
        root,
        [
          "--require",
          join(tools, "preload.cjs"),
          join(tools, "syntax-parse.js"),
          join(tools, "input.json"),
        ],
        env,
      );
      assert.equal(ran.status, 0, ran.stderr);
      return {
        document: JSON.parse(ran.stdout) as Document,
        raw: ran.stdout,
        options: readFileSync(record, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => (JSON.parse(l) as { options: unknown }).options),
      };
    },
  };
}

const project: Record<string, string> = {
  "ok-script.js": `const fs = require("node:fs");\nmodule.exports = fs.sep;\n`,
  "ok-module.mjs": `import { sep } from "node:path";\nexport default sep;\n`,
  "ok-shebang.js": `#!/usr/bin/env node\nconsole.log("hi");\n`,
  "bad.js": `const a = 1;\nconst x = ;\n`,
  "bad-shebang.js": `#!/usr/bin/env node\nconst x = ;\n`,
  "bad-module.cjs": `import { sep } from "node:path";\n`,
  "bad-unicode.js": `const s = "😀" + ;\n`,
};

test("the output is one document with the node version, the count, the failures and the errors", (t) => {
  const p = prepare(t, project);

  const { document, raw } = p.run(["ok-script.js", "ok-module.mjs"]);

  assert.deepEqual(Object.keys(document), [
    "node_version",
    "checked",
    "failures",
    "errors",
  ]);
  assert.equal(document.node_version, process.version);
  assert.equal(document.checked, 2);
  assert.deepEqual(document.failures, []);
  assert.deepEqual(document.errors, []);
  assert.equal(
    raw.endsWith("\n"),
    false,
    "a single JSON document without a trailing line",
  );
});

test("a failure has the shown path, line, column, rule, message and the output without frames", (t) => {
  const p = prepare(t, project, "svc/");

  const { document } = p.run(["bad.js"]);

  assert.equal(document.checked, 1);
  assert.equal(document.failures.length, 1);
  const [f] = document.failures;
  assert.ok(f);
  assert.deepEqual(Object.keys(f), [
    "path",
    "line",
    "column",
    "rule",
    "message",
    "output",
  ]);
  assert.deepEqual(
    {
      path: f.path,
      line: f.line,
      column: f.column,
      rule: f.rule,
      message: f.message,
    },
    {
      path: "svc/bad.js",
      line: 2,
      column: 11,
      rule: "SyntaxError",
      message: "Unexpected token ';'",
    },
  );
  assert.ok(f.output.startsWith("svc/bad.js:2\nconst x = ;\n"), f.output);
  assert.ok(f.output.includes("SyntaxError: Unexpected token ';'"));
  assert.equal(
    f.output.includes(p.root),
    false,
    "the container path is not shown",
  );
  assert.equal(
    f.output.split("\n").some((l) => l.startsWith("    at ")),
    false,
    "no stack frames",
  );
  assert.doesNotMatch(f.output, /^Node\.js v/m);
});

test("a script, a module and a file with a shebang line that parse are no failure", (t) => {
  const p = prepare(t, project);

  const { document } = p.run([
    "ok-script.js",
    "ok-module.mjs",
    "ok-shebang.js",
  ]);

  assert.equal(document.checked, 3);
  assert.deepEqual(document.failures, []);
});

test("a shebang line counts as line 1 of the file", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad-shebang.js"]);

  assert.deepEqual(
    document.failures.map((f) => [f.line, f.column]),
    [[2, 11]],
  );
});

test("a module statement in a CommonJS file is a failure of that file", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad-module.cjs"]);

  assert.equal(document.failures.length, 1);
  assert.equal(document.failures[0]?.rule, "SyntaxError");
  assert.match(
    document.failures[0].message,
    /import statement outside a module/,
  );
});

test("the column counts characters and not UTF-16 units", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad-unicode.js"]);

  assert.equal(document.failures[0]?.column, 17);
});

test("every file is checked and the failures come in the order of the list", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad.js", "ok-script.js", "bad-shebang.js"]);

  assert.equal(document.checked, 3);
  assert.deepEqual(
    document.failures.map((f) => f.path),
    ["bad.js", "bad-shebang.js"],
  );
});

test("a path is literal and never a glob", (t) => {
  const p = prepare(t, {
    "[ab].js": `const x = ;\n`,
    "a.js": `const ok = 1;\n`,
    "b.js": `const ok = 1;\n`,
  });

  const { document } = p.run(["[ab].js"]);

  assert.deepEqual(
    document.failures.map((f) => f.path),
    ["[ab].js"],
  );
});

test("a file that is not there is a failure without a position, not an error", (t) => {
  const p = prepare(t, project, "svc/");

  const { document } = p.run(["missing.js"]);

  assert.equal(document.failures.length, 1);
  const f = document.failures[0];
  assert.ok(f);
  assert.deepEqual(
    [f.path, f.line, f.column, f.rule],
    ["svc/missing.js", 0, 0, "Error"],
  );
  assert.ok(f.output.includes("Cannot find module 'svc/missing.js'"), f.output);
  assert.deepEqual(document.errors, []);
});

test("each file runs with the limits of the helper: 60 seconds and 16 MiB of output", (t) => {
  const p = prepare(t, project);

  const { options } = p.run(["ok-script.js", "bad.js"]);

  assert.equal(options.length, 2);
  for (const o of options) {
    assert.deepEqual(
      {
        timeout: (o as Record<string, unknown>).timeout,
        maxBuffer: (o as Record<string, unknown>).maxBuffer,
        encoding: (o as Record<string, unknown>).encoding,
      },
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
    );
  }
});

test("a check that runs out of time is an error of that file and the others still run", (t) => {
  const p = prepare(t, { ...project });
  // A named pipe without a writer blocks `node --check` while it opens the file.
  execFileSync("mkfifo", [join(p.root, "stuck.js")]);

  const { document } = p.run(["stuck.js", "bad.js"], { timeout: 500 });

  assert.equal(document.errors.length, 1);
  assert.equal(document.errors[0]?.path, "stuck.js");
  assert.match(document.errors[0].message, /ETIMEDOUT/);
  assert.deepEqual(
    document.failures.map((f) => f.path),
    ["bad.js"],
  );
  assert.equal(document.checked, 2);
});

test("a check whose output is over the buffer is an error of that file", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad.js"], { maxBuffer: 20 });

  assert.deepEqual(document.failures, []);
  assert.equal(document.errors.length, 1);
  assert.equal(document.errors[0]?.path, "bad.js");
  assert.match(document.errors[0].message, /ENOBUFS/);
});

// --- the Check reads the helper's document ---

/**
 * A Driver that answers the Check's container with a real run of the helper:
 * the Snapshot's mount is the project's folder here.
 */
function helperDriver(
  t: TestContext,
  root: string,
  limits: Limits = {},
): Driver {
  return {
    runContainer(
      _signal: AbortSignal,
      spec: ContainerSpec,
    ): Promise<ContainerResult> {
      const dir = tempDir(t);
      for (const f of spec.files ?? []) {
        writeFileSync(join(dir, f.path.split("/").pop() ?? ""), f.content);
      }
      const inputFile = join(dir, "input.json");
      writeFileSync(
        inputFile,
        readFileSync(inputFile, "utf8").replaceAll('"/snapshot', `"${root}`),
      );
      writeFileSync(join(dir, "preload.cjs"), preloadSource);
      const env: Record<string, string> = {
        JSPF_TEST_RECORD: join(dir, "record.jsonl"),
      };
      if (limits.timeout !== undefined) {
        env.JSPF_TEST_TIMEOUT = String(limits.timeout);
        withoutCoverage(env);
      }
      const ran = runNode(
        root,
        [
          "--require",
          join(dir, "preload.cjs"),
          join(dir, "syntax-parse.js"),
          inputFile,
        ],
        env,
      );
      return Promise.resolve({
        exitCode: ran.status ?? -1,
        oomKilled: false,
        stdout: Buffer.from(ran.stdout),
        stderr: Buffer.from(ran.stderr),
        stoppedAfterGrace: false,
      });
    },
  } as unknown as Driver;
}

async function runCheckOver(
  t: TestContext,
  files: Record<string, string>,
  prepared: (root: string) => void = () => undefined,
  limits: Limits = {},
): Promise<Result> {
  const root = writeTree(t, { "package.json": `{"name":"demo"}`, ...files });
  prepared(root);
  const proj = discover(root);
  return runCheck(
    "syntax.parse",
    new Input({
      project: proj,
      context: packageContext(proj, "."),
      originalPath: proj.root,
      snapshotDir: proj.root,
      snapshotVolume: "jspf-run-snapshot",
      network: "jspf-run-net",
      docker: helperDriver(t, proj.root, limits),
    }),
  );
}

test("the Check reads the helper's failures as Gate Findings with their position", async (t) => {
  const res = await runCheckOver(t, {
    "src/ok.js": `module.exports = 1;\n`,
    "src/bad.js": `const a = 1;\nconst x = ;\n`,
    "src/cli.js": `#!/usr/bin/env node\nconst x = ;\n`,
  });

  assert.equal(res.status, "completed", res.reason);
  assert.equal(res.tool?.version, process.version);
  const findings = (res.findings ?? []).filter(
    (f) => f.rule_id === "SyntaxError",
  );
  assert.deepEqual(
    findings.map((f) => [
      f.locations[0]?.path,
      f.locations[0]?.start?.line,
      f.locations[0]?.start?.column,
      f.gate,
    ]),
    [
      ["src/bad.js", 2, 11, true],
      ["src/cli.js", 2, 11, true],
    ],
  );
  assert.match(findings[0]?.evidence[0]?.text ?? "", /Unexpected token ';'/);
});

test("the Check reads the helper's error of one file as a partial result", async (t) => {
  const res = await runCheckOver(
    t,
    { "src/ok.js": `module.exports = 1;\n` },
    (root) => {
      execFileSync("mkfifo", [join(root, "src", "stuck.js")]);
    },
    { timeout: 500 },
  );

  assert.deepEqual(
    [res.status, res.reasonCode],
    ["partial", "check_could_not_run_on_some_files"],
  );
  assert.match(
    res.reason ?? "",
    /could not be run on 1 of 2 files, for example src\/stuck\.js: .*ETIMEDOUT/,
  );
});

// --- the file kinds the Check meets: testdata/projects/syntax-file-kinds ---

const kindsProject = resolve(
  import.meta.dirname,
  "..",
  "..",
  "testdata",
  "projects",
  "syntax-file-kinds",
);

/** runCheckOnKinds runs the Check in the package at path of the project, with the real helper. */
async function runCheckOnKinds(t: TestContext, path: string): Promise<Result> {
  const proj = discover(kindsProject);
  return runCheck(
    "syntax.parse",
    new Input({
      project: proj,
      context: packageContext(proj, path),
      originalPath: proj.root,
      snapshotDir: proj.root,
      snapshotVolume: "jspf-run-snapshot",
      network: "jspf-run-net",
      docker: helperDriver(t, proj.root),
    }),
  );
}

function positions(res: Result) {
  return (res.findings ?? []).map((f) => ({
    path: f.locations[0]?.path,
    line: f.locations[0]?.start?.line,
    column: f.locations[0]?.start?.column,
    rule: f.rule_id,
    gate: f.gate,
    severity: f.severity,
  }));
}

test("syntax-file-kinds: a .mjs file, a .cjs file and a file with a shebang line each give one Finding at their line, and the valid file of each kind gives none", async (t) => {
  const res = await runCheckOnKinds(t, ".");

  assert.equal(res.status, "completed", res.reason);
  assert.equal(res.tool?.version, process.version);
  assert.deepEqual(positions(res), [
    {
      path: "bin/broken-tool.js",
      line: 4,
      column: 13,
      rule: "SyntaxError",
      gate: true,
      severity: "error",
    },
    {
      path: "src/broken.cjs",
      line: 5,
      column: 28,
      rule: "SyntaxError",
      gate: true,
      severity: "error",
    },
    {
      path: "src/broken.mjs",
      line: 3,
      column: 26,
      rule: "SyntaxError",
      gate: true,
      severity: "error",
    },
  ]);
});

test("syntax-file-kinds: a .js file of a sub-package with type module is parsed as a module: its import is valid, its syntax error is a Finding, and a with statement, which only a module refuses, is one too", async (t) => {
  const res = await runCheckOnKinds(t, "packages/esm");

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(
    positions(res).map((f) => [f.path, f.line, f.column, f.gate]),
    [
      ["packages/esm/src/broken.js", 3, 31, true],
      ["packages/esm/src/sloppy.js", 3, 1, true],
    ],
  );
  const sloppy = (res.findings ?? []).find(
    (f) => f.locations[0]?.path === "packages/esm/src/sloppy.js",
  );
  assert.match(
    sloppy?.evidence[0]?.text ?? "",
    /Strict mode code may not include a with statement/,
  );
});
