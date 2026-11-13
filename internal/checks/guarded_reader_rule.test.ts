// One reader of project files (spec 21, finding E1, ticket 20): a module of
// Discovery, redaction, the Checks or the engine that reads a project file with
// Node's file functions instead of the guarded reader of readcap.ts has its
// own guard, and the guards of the same files then differ. This test reads the
// sources and names such a module.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const repository = join(import.meta.dirname, "..", "..");
const folders = ["checks", "discovery", "engine", "redact"];

// reads are the calls that read a file's content or open it.
const reads =
  /(?<![.\w])(readFileSync|readFile|openSync|readSync|createReadStream|opendirSync)\s*\(/g;

// openers are the modules that may read after the guarded reader opened the
// file for them: readcap.ts itself, and the one that gets a descriptor from
// openGuarded.
const mayReadADescriptor = new Set(["internal/checks/readcap.ts"]);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...sources(path));
    } else if (
      e.name.endsWith(".ts") &&
      !e.name.includes(".test.") &&
      !e.name.includes(".testutil.")
    ) {
      out.push(path);
    }
  }
  return out;
}

// withoutComments blanks out the comments, which may name the functions.
function withoutComments(text: string): string {
  return text
    .replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** directReads returns "file:line call" for every read that is not the tool's own asset or a descriptor of the guarded reader. */
function directReads(rel: string, text: string): string[] {
  if (mayReadADescriptor.has(rel)) {
    return [];
  }
  const code = withoutComments(text);
  const out: string[] = [];
  for (const m of code.matchAll(reads)) {
    const after = code.slice(m.index + m[0].length);
    const call = m[1] ?? "";
    // The tool's own scripts and rules are read from its package, not from
    // the project.
    if (/^\s*new URL\(/.test(after)) {
      continue;
    }
    // A descriptor that openGuarded returned.
    if (call === "readSync" && code.includes("openGuarded(")) {
      continue;
    }
    const line = code.slice(0, m.index).split("\n").length;
    out.push(`${rel}:${String(line)} ${call}(`);
  }
  return out;
}

test("no module of Discovery, redaction, the Checks or the engine reads a project file without the guarded reader", () => {
  const found: string[] = [];
  let seen = 0;
  for (const folder of folders) {
    for (const file of sources(join(repository, "internal", folder))) {
      seen++;
      found.push(
        ...directReads(relative(repository, file), readFileSync(file, "utf8")),
      );
    }
  }

  assert.ok(seen > 100, "the sources were found");
  assert.deepEqual(
    found,
    [],
    "read project files with readGuarded, readCapped, readPrefix or openGuarded of internal/checks/readcap.ts",
  );
});

test("the rule sees a direct read and lets the tool's own assets and descriptors of the guarded reader be", () => {
  const read = "import { readFileSync } from 'node:fs';\nreadFileSync(path);\n";
  assert.deepEqual(directReads("internal/checks/a.ts", read), [
    "internal/checks/a.ts:2 readFileSync(",
  ]);
  for (const call of ["openSync(p, 'r')", "createReadStream(p)"]) {
    assert.equal(directReads("a.ts", `${call};\n`).length, 1, call);
  }
  assert.deepEqual(
    directReads("a.ts", "const s = readFileSync(new URL('js/a.js', u));"),
    [],
  );
  assert.deepEqual(
    directReads(
      "a.ts",
      "// readFileSync(path) in a comment\nfs.readFileSync(p)",
    ),
    [],
  );
  assert.deepEqual(
    directReads(
      "a.ts",
      "const o = openGuarded(root, rel);\nreadSync(o.fd, b);\n",
    ),
    [],
  );
});
