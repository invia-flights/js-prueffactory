// Helper seam for syntax.parse (spec 23, ticket 05; R5, T14; spec 15, ticket
// 14; L10, L11): the helper js/syntax-parse.js runs under the host's Node on
// files that the test prepares, and the Check's own reader reads what it
// printed. The helper needs nothing but Node. Its output lines and each of its
// limits are pinned here; the Docker tests run it in the package's own Node
// image.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, type TestContext, test } from "node:test";

import type {
  ContainerResult,
  ContainerSpec,
  Driver,
} from "../docker/driver.ts";
import { ContainerInterrupted } from "../docker/driver.ts";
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

/** Line is one line of the helper's output: a JSON document of its own. */
type Line = Record<string, unknown>;

/**
 * Document is what the lines say: the version of Node, the number of files
 * that have a result, the failures and the errors, each in the order of the
 * lines.
 */
interface Document {
  node_version: string;
  checked: number;
  failures: Failure[];
  errors: { path: string; message: string }[];
}

/** documentOf collects the result lines of a helper's output. */
function documentOf(lines: Line[]): Document {
  const doc: Document = {
    node_version: "",
    checked: 0,
    failures: [],
    errors: [],
  };
  for (const l of lines) {
    if (typeof l.node_version === "string") doc.node_version = l.node_version;
    if (typeof l.state !== "string") continue;
    doc.checked++;
    if (l.state === "failed") {
      const failure = { ...l } as Record<string, unknown>;
      delete failure.state;
      doc.failures.push(failure as unknown as Failure);
    }
    if (l.state === "error") {
      doc.errors.push({ path: l.path as string, message: l.message as string });
    }
  }
  return doc;
}

/**
 * Limits changes what the helper's `node --check` calls do, for a test: a
 * preload wraps spawn, records the options the helper passed and then
 * replaces the time limit (of a file named stuck.js only), the CPU count of
 * the machine and the speed of the files named by `slow`. The record is how a
 * test pins the real limits without waiting a minute, and how it counts the
 * children that run at a time.
 */
interface Limits {
  timeout?: number;
  /** cpus is what os.availableParallelism() answers. */
  cpus?: number;
  /** slow is a pattern of file paths: those children start 1.5 s late. */
  slow?: string;
}

const preloadSource = `
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const real = cp.spawn;
let active = 0;
if (process.env.JSPF_TEST_CPUS) os.availableParallelism = () => Number(process.env.JSPF_TEST_CPUS);
cp.spawn = function (file, args, options) {
  const o = { ...options };
  const target = String(args[args.length - 1]);
  // The shorter time limit is for the file that never ends only: the others
  // keep the helper's own limit, whatever the speed of the machine.
  if (process.env.JSPF_TEST_TIMEOUT && /[\\\\/]stuck\\.js$/.test(target)) o.timeout = Number(process.env.JSPF_TEST_TIMEOUT);
  if (process.env.JSPF_TEST_SLOW && new RegExp(process.env.JSPF_TEST_SLOW).test(target)) {
    o.env = { ...process.env, NODE_OPTIONS: "--require " + process.env.JSPF_TEST_DELAY };
  }
  active++;
  fs.appendFileSync(process.env.JSPF_TEST_RECORD, JSON.stringify({ args: args.slice(0, -1), options, active }) + "\\n");
  const child = real.call(this, file, args, o);
  child.once("close", () => { active--; });
  return child;
};
`;

const delaySource = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);\n`;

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

/** helperEnv is the environment of the helper for the limits of a test. */
function helperEnv(
  record: string,
  delay: string,
  limits: Limits,
): Record<string, string> {
  const env: Record<string, string> = {
    JSPF_TEST_RECORD: record,
    JSPF_TEST_DELAY: delay,
  };
  if (limits.timeout !== undefined)
    env.JSPF_TEST_TIMEOUT = String(limits.timeout);
  if (limits.cpus !== undefined) env.JSPF_TEST_CPUS = String(limits.cpus);
  if (limits.slow !== undefined) env.JSPF_TEST_SLOW = limits.slow;
  if (limits.timeout !== undefined || limits.slow !== undefined)
    withoutCoverage(env);
  return env;
}

/** parseLines reads the lines of a helper's output; each must be a whole JSON document. */
function parseLines(stdout: string): Line[] {
  assert.ok(stdout === "" || stdout.endsWith("\n"), "ends in a newline");
  return stdout
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Line);
}

interface Prepared {
  /** run runs the helper over the files (paths relative to the root). */
  run(
    files: string[],
    limits?: Limits,
    inputCpus?: number,
  ): {
    lines: Line[];
    document: Document;
    raw: string;
    options: unknown[];
    /** maxActive is the most children that ran at a time. */
    maxActive: number;
  };
  /** start starts the helper and does not wait for it. */
  start(files: string[], limits?: Limits): ChildProcess;
  root: string;
}

/** roots are the project folders of this file's tests: the leftover check looks for children that name one. */
const roots = new Set<string>();

/** survivors lists the processes of the machine whose command line names a root of this file. */
function survivors(): string[] {
  const table = execFileSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  return table
    .split("\n")
    .filter((line) => [...roots].some((root) => line.includes(root)));
}

// A test that leaves a `node --check` behind, blocked on a named pipe for
// good, fills the machine with processes over the days (found in 2026-11:
// hundreds, hours old). The folders are removed by now, so only a process
// that is still there can fail this.
after(async () => {
  const deadline = Date.now() + 10_000;
  let left = survivors();
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    left = survivors();
  }
  assert.deepEqual(left, [], "processes of this file's tests still run");
});

/**
 * killGroup ends the helper and every process it started, whatever they are
 * blocked on. The helper leads a group of its own (`detached`).
 */
function killGroup(helper: ChildProcess): void {
  if (helper.pid === undefined) return;
  try {
    process.kill(-helper.pid, "SIGKILL");
  } catch {
    // the group is gone already
  }
}

function prepare(
  t: TestContext,
  project: Record<string, string>,
  prefix = "",
): Prepared {
  const root = tempDir(t);
  roots.add(root);
  writeFiles(root, project);
  const tools = tempDir(t);
  writeFileSync(join(tools, "syntax-parse.js"), helperSource);
  writeFileSync(join(tools, "preload.cjs"), preloadSource);
  writeFileSync(join(tools, "delay.cjs"), delaySource);
  const record = join(tools, "record.jsonl");
  const args = [
    "--require",
    join(tools, "preload.cjs"),
    join(tools, "syntax-parse.js"),
    join(tools, "input.json"),
  ];
  const writeInput = (files: string[], cpus?: number): void => {
    writeFileSync(record, "");
    writeFileSync(
      join(tools, "input.json"),
      JSON.stringify({
        root,
        display_prefix: prefix,
        ...(cpus === undefined ? {} : { cpus }),
        files: files.map((path) => ({ path })),
      }),
    );
  };
  return {
    root,
    run(files, limits = {}, inputCpus) {
      writeInput(files, inputCpus);
      const ran = runNode(
        root,
        args,
        helperEnv(record, join(tools, "delay.cjs"), limits),
      );
      assert.equal(ran.status, 0, ran.stderr);
      const written = readFileSync(record, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { options: unknown; active: number });
      const lines = parseLines(ran.stdout);
      return {
        lines,
        document: documentOf(lines),
        raw: ran.stdout,
        options: written.map((w) => w.options),
        maxActive: Math.max(0, ...written.map((w) => w.active)),
      };
    },
    start(files, limits = {}) {
      writeInput(files);
      // A group of its own: killing the helper alone leaves its `node
      // --check` children behind, so the test ends the whole group.
      const helper = spawn(process.execPath, args, {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          ...helperEnv(record, join(tools, "delay.cjs"), limits),
          NODE_V8_COVERAGE: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      t.after(() => {
        killGroup(helper);
      });
      return helper;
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

test("the output is one line for the node version, one line for each file and a last line that says it is done", (t) => {
  const p = prepare(t, project);

  const { lines, document, raw } = p.run(["ok-script.js", "ok-module.mjs"]);

  assert.deepEqual(lines[0], { node_version: process.version });
  assert.deepEqual(lines.at(-1), { done: true });
  assert.deepEqual(
    lines
      .slice(1, -1)
      .map((l) => [l.path, l.state])
      .sort(),
    [
      ["ok-module.mjs", "ok"],
      ["ok-script.js", "ok"],
    ],
  );
  assert.equal(document.node_version, process.version);
  assert.equal(document.checked, 2);
  assert.deepEqual(document.failures, []);
  assert.deepEqual(document.errors, []);
  assert.ok(raw.endsWith("}\n"), "every line ends in a newline");
});

test("a failure has the shown path, line, column, rule, message and the output without frames", (t) => {
  const p = prepare(t, project, "svc/");

  const { lines, document } = p.run(["bad.js"]);

  assert.equal(document.checked, 1);
  assert.equal(document.failures.length, 1);
  const [f] = document.failures;
  assert.ok(f);
  assert.deepEqual(Object.keys(lines[1] ?? {}), [
    "path",
    "state",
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

test("every file is checked and has its line", (t) => {
  const p = prepare(t, project);

  const { document } = p.run(["bad.js", "ok-script.js", "bad-shebang.js"]);

  assert.equal(document.checked, 3);
  assert.deepEqual(document.failures.map((f) => f.path).sort(), [
    "bad-shebang.js",
    "bad.js",
  ]);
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

test("each file runs with the time limit of the helper: 60 seconds", (t) => {
  const p = prepare(t, project);

  const { options } = p.run(["ok-script.js", "bad.js"]);

  assert.equal(options.length, 2);
  for (const o of options) {
    assert.equal((o as Record<string, unknown>).timeout, 60_000);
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

// --- L11: a syntax error on a very long line ---

/** longLine is a line of 100 KiB, longer than a pipe holds, with the error at its start. */
const longLine = `const x = ; ${"a".repeat(100 * 1024)}\n`;

test("a syntax error on a line of 100 KiB keeps its message and its column, and the output stays small", (t) => {
  const p = prepare(t, { "min.js": longLine });

  const { document, raw } = p.run(["min.js"]);

  const [f] = document.failures;
  assert.ok(f, "a failure of the file");
  assert.deepEqual(
    [f.line, f.column, f.rule, f.message],
    [1, 11, "SyntaxError", "Unexpected token ';'"],
  );
  assert.ok(f.output.startsWith("min.js:1\nconst x = ; aaa"), f.output);
  assert.ok(f.output.includes("SyntaxError: Unexpected token ';'"));
  assert.ok(f.output.length < 4096, `${String(f.output.length)} characters`);
  assert.ok(raw.length < 8192, `${String(raw.length)} bytes of output`);
});

test("a syntax error beyond column 1,000 of a long line keeps its message and line; V8 shows no caret there, so the column is 0", (t) => {
  const p = prepare(t, {
    "min.js": `${"var a = 1;".repeat(10_000)} const x = ;\n`,
  });

  const { document } = p.run(["min.js"]);

  const [f] = document.failures;
  assert.ok(f, "a failure of the file");
  assert.deepEqual(
    [f.line, f.column, f.rule, f.message],
    [1, 0, "SyntaxError", "Unexpected token ';'"],
  );
  assert.ok(f.output.length < 4096, `${String(f.output.length)} characters`);
});

test("the error output of a child is read up to 1 MiB: over it the message and the column still come from the first and the last lines", (t) => {
  const p = prepare(t, {
    "huge.js": `const x = ; ${"a".repeat(3 * 1024 * 1024)}\n`,
  });

  const { document, raw } = p.run(["huge.js"]);

  const [f] = document.failures;
  assert.ok(f, "a failure of the file");
  assert.deepEqual(
    [f.line, f.column, f.rule, f.message],
    [1, 11, "SyntaxError", "Unexpected token ';'"],
  );
  assert.ok(f.output.length < 4096, `${String(f.output.length)} characters`);
  assert.ok(raw.length < 8192, `${String(raw.length)} bytes of output`);
});

// --- L10: results as the helper goes, and as many files at a time as CPUs ---

/**
 * fifo makes a named pipe without a writer: `node --check` on it blocks
 * while it opens the file. The test ends the helper's whole process group
 * (`killGroup`), so no child outlives it. Letting go of the pipe in an
 * `after` hook does not do that: the hooks run in the order they were
 * registered, so the removal of the folder has taken the pipe away by then.
 */
function fifo(path: string): void {
  execFileSync("mkfifo", [path]);
}

test("the results of the files checked so far are complete lines when the helper is killed", async (t) => {
  const files: Record<string, string> = {};
  const names: string[] = [];
  for (let i = 0; i < 200; i++) {
    const name = `f${String(i).padStart(3, "0")}.js`;
    files[name] =
      i % 5 === 0 ? `const x = ;\n` : `module.exports = ${String(i)};\n`;
    if (i < 50) names.push(name);
  }
  const p = prepare(t, files);
  // The 51st and 52nd file never finish, so the helper is in the middle of
  // its work when the test ends it.
  fifo(join(p.root, "stuck-1.js"));
  fifo(join(p.root, "stuck-2.js"));
  names.push("stuck-1.js", "stuck-2.js");
  for (let i = 50; i < 200; i++)
    names.push(`f${String(i).padStart(3, "0")}.js`);

  const helper = p.start(names, { cpus: 2 });
  let out = "";
  helper.stdout?.setEncoding("utf8");
  helper.stdout?.on("data", (d: string) => {
    out += d;
  });
  const closed = new Promise<void>((resolveClosed) =>
    helper.once("close", () => {
      resolveClosed();
    }),
  );
  const done = (): number =>
    out.split("\n").filter((l) => l.startsWith('{"path"')).length;
  const deadline = Date.now() + 90_000;
  while (done() < 50 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  killGroup(helper);
  await closed;

  const complete = out.slice(0, out.lastIndexOf("\n") + 1);
  const lines = parseLines(complete);
  const results = lines.filter((l) => typeof l.state === "string");
  assert.ok(
    results.length >= 50,
    `${String(results.length)} results before the helper was killed`,
  );
  assert.deepEqual(lines[0], { node_version: process.version });
  assert.equal(
    lines.some((l) => l.done === true),
    false,
    "it did not get to its last line",
  );
});

test("with 2 CPUs the helper runs two checks at a time and never three", (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 16; i++)
    files[`f${String(i)}.js`] = `module.exports = ${String(i)};\n`;
  const p = prepare(t, files);

  const { maxActive, document } = p.run(Object.keys(files), { cpus: 2 });

  assert.equal(maxActive, 2);
  assert.equal(document.checked, 16);
});

test("with 1 CPU the helper runs one check at a time", (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 6; i++)
    files[`f${String(i)}.js`] = `module.exports = ${String(i)};\n`;
  const p = prepare(t, files);

  const { maxActive } = p.run(Object.keys(files), { cpus: 1 });

  assert.equal(maxActive, 1);
});

test("a CPU count in the input caps what the machine reports", (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 16; i++)
    files[`f${String(i)}.js`] = `module.exports = ${String(i)};\n`;
  const p = prepare(t, files);

  const { maxActive } = p.run(Object.keys(files), { cpus: 8 }, 2);

  assert.equal(maxActive, 2);
});

test("a line comes when its check finishes, not in the order of the list", (t) => {
  const p = prepare(t, {
    "slow.js": `const a = ;\n`,
    "fast.js": `const b = ;\n`,
  });

  const { lines } = p.run(["slow.js", "fast.js"], {
    cpus: 2,
    slow: "slow\\.js$",
  });

  assert.deepEqual(
    lines.filter((l) => l.state !== undefined).map((l) => l.path),
    ["fast.js", "slow.js"],
  );
});

// --- the Check reads the helper's lines ---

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
      writeFileSync(join(dir, "delay.cjs"), delaySource);
      const ran = runNode(
        root,
        [
          "--require",
          join(dir, "preload.cjs"),
          join(dir, "syntax-parse.js"),
          inputFile,
        ],
        helperEnv(join(dir, "record.jsonl"), join(dir, "delay.cjs"), limits),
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

/** answering is a Driver whose container ends as the test says. */
function answering(answer: () => ContainerResult | Error): Driver {
  return {
    runContainer(): Promise<ContainerResult> {
      const a = answer();
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
  } as unknown as Driver;
}

function finished(stdout: string, exitCode = 0): ContainerResult {
  return {
    exitCode,
    oomKilled: false,
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
    stoppedAfterGrace: false,
  };
}

/** interruptedAfter is a container that the time limit ended after it wrote stdout. */
function interruptedAfter(stdout: string): ContainerInterrupted {
  return new ContainerInterrupted(
    AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
    Buffer.from(stdout),
    Buffer.alloc(0),
  );
}

function jsonLines(...docs: Line[]): string {
  return docs.map((d) => JSON.stringify(d) + "\n").join("");
}

async function runCheckWith(
  files: Record<string, string>,
  docker: (root: string) => Driver,
  prepared: ((root: string) => void) | undefined,
  t: TestContext,
): Promise<Result> {
  const root = writeTree(t, {
    "package.json": `{"name":"demo"}`,
    ...files,
  });
  prepared?.(root);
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
      docker: docker(proj.root),
    }),
  );
}

async function runCheckOver(
  t: TestContext,
  files: Record<string, string>,
  prepared: (root: string) => void = () => undefined,
  limits: Limits = {},
): Promise<Result> {
  return runCheckWith(
    files,
    (root) => helperDriver(t, root, limits),
    prepared,
    t,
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

test("the Findings come in the order of the paths, whichever check finishes first", async (t) => {
  const res = await runCheckOver(
    t,
    {
      "src/a-slow.js": `const a = ;\n`,
      "src/b-fast.js": `const b = ;\n`,
    },
    () => undefined,
    { cpus: 2, slow: "a-slow\\.js$" },
  );

  assert.equal(res.status, "completed", res.reason);
  assert.deepEqual(
    (res.findings ?? []).map((f) => f.locations[0]?.path),
    ["src/a-slow.js", "src/b-fast.js"],
  );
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

test("a long line of output is cut around the error column to 4 KiB, whatever helper printed it", async (t) => {
  const output =
    "src/min.js:1\n" +
    "x".repeat(5000) +
    "THE-ERROR" +
    "y".repeat(100_000) +
    "\n" +
    " ".repeat(5000) +
    "^\n\nSyntaxError: Unexpected token ';'";
  const res = await runCheckWith(
    { "src/min.js": `;\n` },
    () =>
      answering(() =>
        finished(
          jsonLines(
            { node_version: "v24.0.0" },
            {
              path: "src/min.js",
              state: "failed",
              line: 1,
              column: 5010,
              rule: "SyntaxError",
              message: "Unexpected token ';'",
              output,
            },
            { done: true },
          ),
        ),
      ),
    undefined,
    t,
  );

  const text = res.findings?.[0]?.evidence[0]?.text ?? "";
  assert.ok(
    Buffer.byteLength(text) <= 4096,
    `${String(text.length)} characters`,
  );
  assert.ok(
    text.includes("THE-ERROR"),
    "the neighbourhood of the column stays",
  );
  assert.ok(text.includes("SyntaxError: Unexpected token ';'"));
  assert.equal(res.findings?.[0]?.evidence[0]?.original_size, null);
});

// --- a container that the time limit or the Budget ended ---

const threeFiles = {
  "src/a.js": `;\n`,
  "src/b.js": `;\n`,
  "src/c.js": `;\n`,
  "src/d.js": `;\n`,
  "src/e.js": `;\n`,
};

const failedLine = (path: string): Line => ({
  path,
  state: "failed",
  line: 1,
  column: 1,
  rule: "SyntaxError",
  message: "Unexpected token ';'",
  output: `${path}:1\n;\n^\n\nSyntaxError: Unexpected token ';'`,
});

test("a container that the time limit ended keeps the results it had written: partial, with the files that were not checked", async (t) => {
  const res = await runCheckWith(
    threeFiles,
    () =>
      answering(() =>
        interruptedAfter(
          // The second file finished first. The last line is cut off.
          jsonLines(
            { node_version: "v24.0.0" },
            failedLine("src/b.js"),
            { path: "src/a.js", state: "ok" },
            failedLine("src/c.js"),
          ) + '{"path":"src/d.j',
        ),
      ),
    undefined,
    t,
  );

  assert.deepEqual(
    [res.status, res.reasonCode, res.keepsStatus],
    ["partial", "files_not_checked", true],
  );
  assert.equal(
    res.reason,
    "2 of 5 files were not checked before the time limit",
  );
  assert.deepEqual(
    (res.findings ?? []).map((f) => f.locations[0]?.path),
    ["src/b.js", "src/c.js"],
  );
  assert.deepEqual(res.limitations, [
    {
      reason_code: "files_not_checked",
      message: "2 of 5 files were not checked before the time limit",
      check_id: "syntax.parse",
      path: "package.json",
    },
  ]);
  assert.equal(res.tool?.version, "v24.0.0");
});

test("a container that was ended before its first line is the Check's time limit: no file was checked", async (t) => {
  const res = await runCheckWith(
    threeFiles,
    () => answering(() => interruptedAfter("")),
    undefined,
    t,
  );

  assert.deepEqual([res.status, res.reasonCode], ["timed_out", "timeout"]);
  assert.equal(res.findings, undefined);
});

test("a container that was ended after every file had its line is complete, not partial", async (t) => {
  const res = await runCheckWith(
    { "src/a.js": `;\n` },
    () =>
      answering(() =>
        interruptedAfter(
          jsonLines({ node_version: "v24.0.0" }, failedLine("src/a.js")),
        ),
      ),
    undefined,
    t,
  );

  assert.equal(res.status, "completed");
  assert.equal(res.findings?.length, 1);
});

test("the error of one file and files that were not checked both show in the reason", async (t) => {
  const res = await runCheckWith(
    threeFiles,
    () =>
      answering(() =>
        interruptedAfter(
          jsonLines(
            { node_version: "v24.0.0" },
            { path: "src/a.js", state: "error", message: "ENOBUFS" },
          ),
        ),
      ),
    undefined,
    t,
  );

  assert.equal(res.status, "partial");
  assert.equal(res.reasonCode, "files_not_checked");
  assert.match(
    res.reason ?? "",
    /^4 of 5 files were not checked before the time limit; node --check could not be run on 1 of 5 files, for example src\/a\.js: ENOBUFS$/,
  );
});

test("a helper that exits cleanly without its last line, or with a line that is no result, is unreadable output, not a failure of a file", async (t) => {
  for (const stdout of [
    jsonLines({ node_version: "v24.0.0" }, { path: "src/a.js", state: "ok" }),
    jsonLines(
      { node_version: "v24.0.0" },
      { path: "src/a.js", state: "meh" },
      { done: true },
    ),
    "not json\n",
    "",
  ]) {
    const res = await runCheckWith(
      { "src/a.js": `module.exports = 1;\n` },
      () => answering(() => finished(stdout)),
      undefined,
      t,
    );

    assert.equal(res.status, "tool_error", stdout);
    assert.equal(res.reasonCode, "tool_output_unreadable", stdout);
    assert.equal(res.findings, undefined);
  }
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
