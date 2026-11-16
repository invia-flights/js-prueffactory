// One copy of each test helper (spec 25, ticket 10, finding C12): a contributor
// who writes a test finds a helper in the test kit (internal/testkit) by its
// name and uses it. A test file or a test utility file that declares a function
// or constant with the name of something the test kit exports is a second copy
// of it, and the two copies drift. This test reads the sources and names such
// a declaration.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const repository = join(import.meta.dirname, "..", "..");
const thisFile = relative(repository, import.meta.filename);

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "testdata") {
        out.push(...testFiles(path));
      }
    } else if (e.name.endsWith(".test.ts") || e.name.endsWith(".testutil.ts")) {
      out.push(path);
    }
  }
  return out;
}

const exportedName =
  /^export (?:declare )?(?:async )?(?:function\*? |const |let |class |enum )(\w+)/gm;
const declaredName =
  /^(?:export )?(?:declare )?(?:async )?(?:function\*? |const |let |class |enum )(\w+)/gm;

/** namesIn gives the names that a pattern with one group finds at the start of a line. */
function namesIn(text: string, pattern: RegExp): string[] {
  return Array.from(text.matchAll(pattern), (m) => m[1] ?? "");
}

function isKit(path: string): boolean {
  return path.startsWith("internal/testkit/") && path.endsWith(".testutil.ts");
}

/**
 * copiesIn returns, for the sources given as path and text, a line for each
 * declaration whose name a test kit file other than its own exports.
 */
function copiesIn(sources: ReadonlyMap<string, string>): string[] {
  const exportedBy = new Map<string, string[]>();
  for (const [path, text] of sources) {
    if (!isKit(path)) continue;
    for (const name of namesIn(text, exportedName)) {
      exportedBy.set(name, [...(exportedBy.get(name) ?? []), path]);
    }
  }
  const found: string[] = [];
  for (const [path, text] of sources) {
    for (const name of namesIn(text, declaredName)) {
      const others = (exportedBy.get(name) ?? []).filter((p) => p !== path);
      if (others.length > 0) {
        found.push(
          `${path} declares ${name}, which ${others.join(", ")} exports`,
        );
      }
    }
  }
  return found.sort();
}

function readSources(): Map<string, string> {
  const sources = new Map<string, string>();
  for (const top of ["bin", "cmd", "dev", "internal"]) {
    for (const path of testFiles(join(repository, top))) {
      sources.set(relative(repository, path), readFileSync(path, "utf8"));
    }
  }
  assert.ok(sources.size > 200, `only ${String(sources.size)} files read`);
  return sources;
}

test("no test file or test utility file declares the name of a helper that the test kit exports", () => {
  assert.deepEqual(copiesIn(readSources()), []);
});

test("a second copy of a kit helper is found in a test file and in a test utility file", () => {
  const sources = new Map([
    [
      "internal/testkit/a.testutil.ts",
      "export function noDocker(): void {}\nexport const answer = 1;\nconst hidden = 2;\n",
    ],
    ["internal/x/b.test.ts", "function noDocker(): void {}\n"],
    ["internal/x/c.testutil.ts", "export const answer = 3;\n"],
    ["internal/x/d.testutil.ts", "export function hidden(): void {}\n"],
    ["internal/x/e.test.ts", "function onlyHere(): void {}\n"],
  ]);
  assert.deepEqual(copiesIn(sources), [
    "internal/x/b.test.ts declares noDocker, which internal/testkit/a.testutil.ts exports",
    "internal/x/c.testutil.ts declares answer, which internal/testkit/a.testutil.ts exports",
  ]);
});

// A fast test that needs a `docker` uses the stand-in of the test kit. A script
// that a test writes under the name docker is a fake of its own, with answers
// that the stand-in does not share. (A Docker test may put a wrapper around the
// real CLI; it needs a daemon and is named *.docker.test.ts.)
const writesDocker =
  /\b(?:writeFileSync|symlinkSync|copyFileSync|linkSync)\((?:\s*\w+,)?\s*join\([^()]*,\s*"docker"\s*\)/;

function fakeDockers(sources: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  for (const [path, text] of sources) {
    // This file holds the samples that the scan must find.
    if (path.endsWith(".docker.test.ts") || isKit(path) || path === thisFile) {
      continue;
    }
    if (writesDocker.test(text))
      found.push(`${path} writes a docker of its own`);
  }
  return found.sort();
}

test("no fast test writes a fake docker: the stand-in of the test kit is the only one", () => {
  assert.deepEqual(fakeDockers(readSources()), []);
});

test("a fake docker is found in a fast test, and not in a Docker test or in the test kit", () => {
  const writer =
    'writeFileSync(join(dir, "docker"), script, { mode: 0o755 });\n';
  const linker = 'symlinkSync(real, join(bin, "docker"));\n';
  const sources = new Map([
    ["internal/x/a.test.ts", writer],
    ["internal/x/b.testutil.ts", linker],
    ["internal/x/c.docker.test.ts", writer],
    ["internal/testkit/docker.testutil.ts", writer],
    [
      "internal/x/d.test.ts",
      'writeFileSync(join(dir, "docker-compose.yml"), "");\n',
    ],
  ]);
  assert.deepEqual(fakeDockers(sources), [
    "internal/x/a.test.ts writes a docker of its own",
    "internal/x/b.testutil.ts writes a docker of its own",
  ]);
});
