// One reader of package.json (spec 25, ticket 02, finding G6): a module that
// reads a file named package.json with the guarded reader's own functions has
// its own rules for the size, the byte order mark, the links and the
// comments, and two modules then see two manifests. readManifest of
// internal/discovery/manifest.ts is the one reader. This test reads the
// sources and names a module that reads a package.json without it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const repository = join(import.meta.dirname, "..", "..");

// readers are the functions that read a file or look at one by path.
const readers =
  /(?<![.\w])(readCapped|readGuarded|readPrefix|readProjectFile|readRegular|regularSize|openGuarded|readFileSync|readFile|parseManifest)\s*\(/g;

// allowed are the modules that may name package.json next to a read: the
// reader itself, and the tool's own package.json, which is no project file.
const allowed = new Map([
  ["internal/discovery/manifest.ts", "the one reader"],
  ["internal/engine/assemble.ts", "the tool's own package.json, by URL"],
  ["internal/lockfile/manifest.ts", "parses the bytes that the reader gave"],
]);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") out.push(...sources(path));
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

// withoutComments blanks out the comments, which may name the file.
function withoutComments(text: string): string {
  return text
    .replaceAll(/\/\*[\s\S]*?\*\//g, (m) => m.replaceAll(/[^\n]/g, " "))
    .replaceAll(/(^|[^:])\/\/[^\n]*/g, "$1");
}

// argumentsOf is the text of the call whose opening parenthesis is at open.
function argumentsOf(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    if (code[i] === ")" && --depth === 0) return code.slice(open, i + 1);
  }
  return code.slice(open);
}

// manifestNames are the names that a module gives a path of a package.json
// (`const rel = join(pkg.path, "package.json")`).
function manifestNames(code: string): string[] {
  const names: string[] = [];
  const assignment = / *(?::[^=;{}]*)?=/y;
  for (const m of code.matchAll(/\b(?:const|let|var) (\w+)/g)) {
    const start = m.index + m[0].length;
    assignment.lastIndex = start;
    // A `for (const x of ...)` is no assignment.
    if (!assignment.test(code)) continue;
    const end = code.indexOf(";", start);
    const statement = code.slice(start, end < 0 ? code.length : end);
    if (statement.includes("package.json")) names.push(m[1] ?? "");
  }
  return names;
}

/**
 * foreignReads returns "file:line call" for every call that reads or
 * inspects a file by path and is given a path of a package.json: its text,
 * the manifest path of the Input, or a name that the module assigned a path
 * of a package.json to.
 */
function foreignReads(rel: string, text: string): string[] {
  if (allowed.has(rel)) return [];
  const code = withoutComments(text);
  const names = manifestNames(code).map((n) => new RegExp(`\\b${n}\\b`));
  const out: string[] = [];
  for (const m of code.matchAll(readers)) {
    const call = m[1] ?? "";
    const args = argumentsOf(code, m.index + m[0].length - 1);
    // The tool's own files are read by URL.
    if (/^\(\s*new URL\(/.test(args)) continue;
    const names_ =
      /package\.json|manifestPath\(/.test(args) ||
      names.some((n) => n.test(args));
    if (!names_) continue;
    const line = code.slice(0, m.index).split("\n").length;
    out.push(`${rel}:${String(line)} ${call}(`);
  }
  return out;
}

test("no module reads a package.json without readManifest", () => {
  const found: string[] = [];
  let seen = 0;
  for (const entry of readdirSync(join(repository, "internal"), {
    withFileTypes: true,
  })) {
    if (!entry.isDirectory() || entry.name === "toolset") continue;
    const dir = join(repository, "internal", entry.name);
    if (!readdirSync(dir, { withFileTypes: true }).length) continue;
    for (const file of sources(dir)) {
      seen++;
      found.push(
        ...foreignReads(relative(repository, file), readFileSync(file, "utf8")),
      );
    }
  }

  assert.ok(seen > 300, "the sources were found");
  assert.deepEqual(
    found,
    [],
    "read a package.json with readManifest of internal/discovery/manifest.ts",
  );
});

test("the rule sees a read of a package.json and lets other reads, the reader and comments be", () => {
  const named =
    'const f = join(pkg.path, "package.json");\nconst d = readCapped(root, f, 10);\n';
  assert.deepEqual(foreignReads("internal/checks/a.ts", named), [
    "internal/checks/a.ts:2 readCapped(",
  ]);
  for (const call of ["regularSize(r, p)", "readPrefix(r, p, 3)"]) {
    assert.equal(
      foreignReads("a.ts", `const p = "x/package.json";\n${call};\n`).length,
      1,
      call,
    );
  }
  assert.equal(
    foreignReads("a.ts", "readCapped(root, input.manifestPath(), 5);").length,
    1,
  );
  assert.equal(
    foreignReads("a.ts", 'const p = "package.json";\nuse(p);\n').length,
    0,
    "a path that is only named",
  );
  assert.equal(
    foreignReads("a.ts", "readCapped(root, join(dir, 'tsconfig.json'), 5);")
      .length,
    0,
    "another file",
  );
  assert.equal(
    foreignReads(
      "a.ts",
      '// the "package.json" is read\nreadCapped(root, f, 1);\n',
    ).length,
    0,
    "a comment",
  );
  assert.equal(
    foreignReads("internal/discovery/manifest.ts", named).length,
    0,
    "the reader",
  );
});
