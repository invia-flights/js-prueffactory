// What dev/ci-installed-check.sh tells the `pack` job of ci.yml, stated from the
// outside: it runs the installed program (here a stand-in `js-prueffactory` at
// the front of PATH) and fails when `version` does not print the commit under
// test, when `help` or `list-checks` exits non-zero, or when `list-checks`
// shows no Check that applies to the project. Nothing here needs Docker.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { tempDir } from "../internal/cli/cli.testutil.ts";

const script = join(import.meta.dirname, "ci-installed-check.sh");
const commit = "0123456789abcdef0123456789abcdef01234567";
const other = "fedcba9876543210fedcba9876543210fedcba98";

const checks = (applicability: string): string =>
  JSON.stringify({
    checks: [
      {
        id: "package.manifest",
        selected: true,
        applicability: [{ context_id: "C-0002", applicability }],
      },
    ],
  });

interface Stand {
  /** version is what `js-prueffactory version` prints on stdout. */
  version?: string;
  versionExit?: number;
  helpExit?: number;
  listExit?: number;
  /** list is what `list-checks --format json` prints. */
  list?: string;
  /** count is what a stand-in `node` prints in place of the real one. */
  count?: string;
}

/** run starts the script with a stand-in program and returns what a user sees. */
function run(
  t: test.TestContext,
  stand: Stand,
  args: string[] = ["0.1.0-dev", commit, "testdata/projects/clean-mocha"],
): { code: number | null; out: string } {
  const dir = tempDir(t);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const files: Record<string, string> = {
    version: stand.version ?? `js-prueffactory 0.1.0-dev ${commit}`,
    list: stand.list ?? checks("applicable"),
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text + "\n");
  }
  const program = join(bin, "js-prueffactory");
  writeFileSync(
    program,
    [
      "#!/bin/sh",
      `case "$1" in`,
      `  version) cat '${join(dir, "version")}'; exit ${String(stand.versionExit ?? 0)} ;;`,
      `  help) echo usage; exit ${String(stand.helpExit ?? 0)} ;;`,
      `  list-checks) cat '${join(dir, "list")}'; exit ${String(stand.listExit ?? 0)} ;;`,
      `esac`,
      `exit 3`,
      "",
    ].join("\n"),
  );
  chmodSync(program, 0o755);
  if (stand.count !== undefined) {
    const node = join(bin, "node");
    writeFileSync(node, `#!/bin/sh\nprintf '%s' '${stand.count}'\n`);
    chmodSync(node, 0o755);
  }
  const result = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: dir },
  });
  return { code: result.status, out: result.stdout + result.stderr };
}

test("an installed program that prints the commit and answers help and list-checks passes", (t) => {
  const r = run(t, {});
  assert.equal(r.code, 0, r.out);
});

test("version that prints another commit fails and names both", (t) => {
  const r = run(t, { version: `js-prueffactory 0.1.0-dev ${other}` });
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(other));
  assert.match(r.out, new RegExp(commit));
});

test("version that prints source in place of the commit fails", (t) => {
  const r = run(t, { version: "js-prueffactory 0.1.0-dev source" });
  assert.equal(r.code, 1);
});

test("version that prints another version fails", (t) => {
  const r = run(t, { version: `js-prueffactory 0.2.0 ${commit}` });
  assert.equal(r.code, 1);
});

test("version with a dirty mark fails: a published tarball is never dirty", (t) => {
  const r = run(t, { version: `js-prueffactory 0.1.0-dev ${commit} dirty` });
  assert.equal(r.code, 1);
  assert.match(r.out, /dirty/);
});

test("version that exits non-zero fails", (t) => {
  const r = run(t, { versionExit: 3 });
  assert.equal(r.code, 1);
});

test("help that exits non-zero fails", (t) => {
  const r = run(t, { helpExit: 3 });
  assert.equal(r.code, 1);
  assert.match(r.out, /help/);
});

test("list-checks that exits non-zero fails", (t) => {
  const r = run(t, { listExit: 3 });
  assert.equal(r.code, 1);
  assert.match(r.out, /list-checks/);
});

test("list-checks that shows no Check for the project fails", (t) => {
  const r = run(t, { list: JSON.stringify({ checks: [] }) });
  assert.equal(r.code, 1);
  assert.match(r.out, /no Check/);
});

test("list-checks whose Checks are all not applicable fails", (t) => {
  const r = run(t, { list: checks("not_applicable") });
  assert.equal(r.code, 1);
  assert.match(r.out, /no Check/);
});

test("list-checks output that is not JSON fails", (t) => {
  const r = run(t, { list: "not json" });
  assert.equal(r.code, 1);
});

test("a missing js-prueffactory on PATH is a usage error with exit code 2", (t) => {
  const dir = tempDir(t);
  const result = spawnSync("bash", [script, "0.1.0-dev", commit, "p"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: dir },
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /js-prueffactory/);
});

test("the wrong number of arguments is a usage error with exit code 2", (t) => {
  const r = run(t, {}, ["0.1.0-dev"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /usage/);
});

test("a count of applicable Checks that is no integer fails and does not pass silently", (t) => {
  for (const count of ["NaN", "", "2x", "1\n2"]) {
    const r = run(t, { count });
    assert.equal(r.code, 1, `${JSON.stringify(count)}: ${r.out}`);
    assert.match(r.out, /did not print a count/);
  }
});

test("a count of 0 and a count of 3 from the real counter are read as numbers", (t) => {
  const zero = run(t, { count: "0" });
  assert.equal(zero.code, 1, zero.out);
  assert.match(zero.out, /no Check/);
  const three = run(t, { count: "3" });
  assert.equal(three.code, 0, three.out);
});
