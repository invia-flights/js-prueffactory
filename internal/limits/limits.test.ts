import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { reserveStart, timeLimit } from "../engine/budget.ts";
import { hour, millisecond, minute } from "../gocompat/time.ts";
import { defaultLimits, limitsOf } from "./limits.ts";

const root = join(import.meta.dirname, "..", "..");

test("the defaults are the limits the README documents", () => {
  const limits = limitsOf();
  assert.equal(limits, defaultLimits);
  assert.equal(limits.installMs, 15 * 60_000);
  assert.equal(limits.suiteRunMs, 30 * 60_000);
  assert.equal(limits.checkMs, 10 * 60_000);
  assert.equal(limits.registryMs, 5 * 60_000);
  // A generator of schema.drift has 2 minutes of the Check's 10.
  assert.equal(limits.generatorMs, 2 * 60_000);
  assert.equal(limits.reserveMs, 60_000);
  // A test Service has a minute to pass its probe, which runs four times a second.
  assert.equal(limits.serviceReadyMs, 60_000);
  assert.equal(limits.servicePollMs, 250);
  // The copy of ESLint's result file out of the tool's folder has a minute.
  assert.equal(limits.readResultFileMs, 60_000);
  // A Run copies at most 4 GiB of the Original, as the README says.
  assert.equal(limits.snapshotMaxBytes, 4 * 1024 * 1024 * 1024);
  // The engine reads the same numbers.
  assert.equal(timeLimit("package.install"), 15n * minute);
  assert.equal(timeLimit("tests.existing"), 30n * minute);
  assert.equal(timeLimit("syntax.parse"), 10n * minute);
  assert.equal(timeLimit("deps.outdated"), 5n * minute);
  assert.equal(timeLimit("tests.flaky"), 24n * hour);
});

test("the reporters wait 30 seconds, and the host's stop is the backstop 10 seconds after that", () => {
  assert.equal(defaultLimits.reporterQuietMs, 30_000);
  assert.equal(
    defaultLimits.exitGraceMs - defaultLimits.reporterQuietMs,
    10_000,
  );
});

test("the test reporters read the environment only for where to write and the end marker, and no limit", () => {
  const names = new Set<string>();
  for (const f of ["mocha-reporter.js", "node-test-reporter.js"]) {
    const text = readFileSync(
      join(root, "internal", "checks", "js", f),
      "utf8",
    );
    for (const m of text.matchAll(/process\.env\.([A-Za-z_0-9]+)/g)) {
      names.add(m[1] ?? "");
    }
    for (const m of text.matchAll(
      /process\.env\[\s*["']([A-Za-z_0-9]+)["']/g,
    )) {
      names.add(m[1] ?? "");
    }
  }
  assert.deepEqual([...names].sort(), ["JSPF_END_MARKER", "JSPF_EVENTS"]);
});

test("a table of limits replaces the named limits and keeps the others", () => {
  const limits = limitsOf({ checkMs: 250, reserveMs: 1_000 });
  assert.equal(limits.checkMs, 250);
  assert.equal(limits.reserveMs, 1_000);
  assert.equal(limits.installMs, defaultLimits.installMs);
  assert.equal(timeLimit("syntax.parse", limits), 250n * millisecond);
  assert.equal(timeLimit("package.install", limits), 15n * minute);
  assert.equal(timeLimit("deps.outdated", limits), 5n * minute);
  // The default table is not touched by a test's table.
  assert.equal(defaultLimits.checkMs, 10 * 60_000);
  assert.ok(Object.isFrozen(limits));
  assert.ok(Object.isFrozen(defaultLimits));
});

test("a limit that is not a positive number of milliseconds, or that no limit has, is refused", () => {
  assert.throws(() => limitsOf({ checkMs: 0 }), /checkMs must be a positive/);
  assert.throws(() => limitsOf({ checkMs: -1 }), /checkMs must be a positive/);
  assert.throws(
    () => limitsOf({ checkMs: Number.NaN }),
    /checkMs must be a positive/,
  );
  assert.throws(
    () => limitsOf({ installMs: Infinity }),
    /installMs must be a positive/,
  );
  assert.throws(
    () => limitsOf({ checkTimeout: 5 } as never),
    /unknown limit checkTimeout/,
  );
  assert.equal(
    limitsOf({ checkMs: undefined } as never).checkMs,
    defaultLimits.checkMs,
  );
});

test("a limit that is a fraction or beyond the safe integers is refused, as the engine needs whole milliseconds", () => {
  for (const bad of [0.5, 1.5, 250.25, 2 ** 53, Number.MAX_VALUE, -0.5]) {
    assert.throws(
      () => limitsOf({ checkMs: bad }),
      /checkMs must be a positive whole number of milliseconds/,
      String(bad),
    );
  }
  assert.throws(
    () => limitsOf({ checkMs: "5" } as never),
    /checkMs must be a positive whole number/,
  );
  assert.equal(limitsOf({ checkMs: 1 }).checkMs, 1);
  assert.equal(
    limitsOf({ checkMs: Number.MAX_SAFE_INTEGER }).checkMs,
    Number.MAX_SAFE_INTEGER,
  );
});

test("the Snapshot size is a number of bytes, whole and positive, and the message says so", () => {
  assert.equal(limitsOf({ snapshotMaxBytes: 1 }).snapshotMaxBytes, 1);
  for (const bad of [0, -5, 1.5]) {
    assert.throws(
      () => limitsOf({ snapshotMaxBytes: bad }),
      /snapshotMaxBytes must be a positive whole number of bytes/,
    );
  }
});

test("only the own limits of the table are limits: a name that every object inherits is unknown", () => {
  for (const name of [
    "toString",
    "constructor",
    "hasOwnProperty",
    "valueOf",
    "__proto__",
  ]) {
    const table = JSON.parse(`{${JSON.stringify(name)}: 5}`) as never;
    assert.throws(() => limitsOf(table), new RegExp(`unknown limit ${name}`));
  }
  assert.throws(
    () => limitsOf(null as never),
    /a table of limits is an object/,
  );
  assert.throws(() => limitsOf(5 as never), /a table of limits is an object/);
});

test("a Run's work ends the reserve before its Budget ends", () => {
  const start = 1_234_567;
  const budget = 30n * minute;
  assert.equal(reserveStart(start, budget), start + 29 * 60_000);
  assert.equal(
    reserveStart(start, budget, limitsOf({ reserveMs: 5_000 })),
    start + 30 * 60_000 - 5_000,
  );
});

// Production code never passes a table and nothing in the environment
// shortens a limit. The first is the entry point, the second is every name
// the sources read from the environment.

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "testdata" && e.name !== "node_modules") {
        out.push(...sources(p));
      }
    } else if (
      p.endsWith(".ts") &&
      !p.endsWith(".test.ts") &&
      !p.endsWith(".testutil.ts")
    ) {
      out.push(p);
    }
  }
  return out;
}

test("the entry script passes no table of limits", () => {
  const entry = readFileSync(
    join(root, "cmd", "js-prueffactory", "main.ts"),
    "utf8",
  );
  const call = /= main\(([\s\S]*?)\n\);/.exec(entry)?.[1] ?? "";
  // args, environment lookup, stdout, stderr, signal: five parameters.
  assert.equal(call.split(",").filter((p) => p.trim() !== "").length, 5, call);
  assert.doesNotMatch(entry, /limits/i);
  assert.doesNotMatch(
    readFileSync(join(root, "bin", "js-prueffactory.js"), "utf8"),
    /limits/i,
  );
  // Only the command front end turns a table into limits.
  const users = [
    ...sources(join(root, "internal")),
    ...sources(join(root, "cmd")),
  ]
    .filter((f) => /\blimitsOf\(/.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f))
    .filter((f) => f !== join("internal", "limits", "limits.ts"));
  assert.deepEqual(users, [join("internal", "cli", "cli.ts")]);
});

test("no environment variable changes a limit: the sources read exactly these names", () => {
  const names = new Set<string>();
  for (const f of [
    ...sources(join(root, "internal")),
    ...sources(join(root, "cmd")),
  ]) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/\bgetenv\(\s*"([A-Za-z_0-9]+)"\s*\)/g)) {
      names.add(m[1] ?? "");
    }
    for (const m of text.matchAll(/process\.env\.([A-Za-z_0-9]+)/g)) {
      names.add(m[1] ?? "");
    }
  }
  // CI_JOB_TIMEOUT and CI_JOB_STARTED_AT shorten the Budget, which is the
  // Run's own, documented limit; the rest name folders and the program search path. The Docker
  // driver passes through the variables that name a daemon.
  assert.deepEqual([...names].sort(), [
    "CI_JOB_STARTED_AT",
    "CI_JOB_TIMEOUT",
    "HOME",
    "PATH",
    "PWD",
    "TMPDIR",
    "XDG_STATE_HOME",
  ]);
});
