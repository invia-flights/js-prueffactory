// One reader of project files (spec 21, finding E1, ticket 20; spec 25,
// ticket 01): a module that reads a project file, or looks at what kind of file
// it is, with Node's file functions instead of the guarded reader of
// readcap.ts has its own guard, and the guards of the same files then differ.
// This test reads the sources of the whole tool and names such a module.
//
// Two kinds of call are looked for. A read opens a file or takes its content
// (readFileSync, openSync, readSync, createReadStream, opendirSync,
// readlinkSync, and the promise forms). A link check asks what a path is
// without the guard (lstatSync, statSync, realpathSync): a module that checks
// a link and then reads the path decides the link question twice, and the
// two answers can differ. Listing the names of a folder (readdirSync) is not
// looked for: it returns names and types, never content, and a caller reads
// a name it found through the guarded reader.
//
// A file that may call them anyway is in `allowed`, with its reason.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const repository = join(import.meta.dirname, "..", "..");
const folders = ["internal", "cmd"];

// reads are the calls that read a file's content, open it or look at it.
const reads =
  /(?<![.\w])(readFileSync|readFile|openSync|readSync|createReadStream|opendirSync|readlinkSync|readlink|lstatSync|lstat|statSync|stat|realpathSync|realpath)\s*\(/g;

// allowed are the files that may call them, each with the reason. The tool's
// own scripts and rules read with `new URL(...)` and need no entry.
const allowed = new Map<string, string>([
  [
    "internal/safefile/safefile.ts",
    "the guard itself: lstat, realpath, open with O_NOFOLLOW and read",
  ],
  [
    "internal/checks/readcap.ts",
    "the guarded reader: reads from the descriptor of the guard and asks lstat only to name a refusal",
  ],
  [
    "internal/snapshot/snapshot.ts",
    "makes the Snapshot copy from the Original, with the link rules of the copy",
  ],
  [
    "internal/gitstate/gitstate.ts",
    "looks at the kind of the entries of the Original's .git folder; the contents are read through safefile (files.ts)",
  ],
  [
    "internal/discovery/discovery.ts",
    "looks at the Snapshot root itself, which the tool made, before it walks it",
  ],
  [
    "internal/redact/npmrc.ts",
    "looks at the Snapshot root itself, which the tool made, before it walks it; the .npmrc files are read through readPrefix",
  ],
  [
    "internal/docker/driver.ts",
    "looks at the tool's own files (the Docker socket path and the toolset)",
  ],
  [
    "internal/docker/procid.ts",
    "reads /proc of the host for the process identity",
  ],
  [
    "internal/docker/tempfolders.ts",
    "reads the tool's own marker files in its temporary folders",
  ],
  [
    "internal/gocompat/os.ts",
    "Go's os package: generic helpers that take a path from the caller",
  ],
  [
    "internal/gocompat/filepath.ts",
    "Go's path/filepath package: generic helpers that take a path from the caller",
  ],
  [
    "internal/cli/reportfolder.ts",
    "reads the marker of the Report folder the user named",
  ],
  [
    "internal/cli/paths.ts",
    "looks at the paths the user gave on the command line",
  ],
]);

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

/** calls returns "file:line call" for every read or link check of the file, apart from the tool's own assets. */
function calls(rel: string, text: string): string[] {
  const code = withoutComments(text);
  const out: string[] = [];
  for (const m of code.matchAll(reads)) {
    const after = code.slice(m.index + m[0].length);
    // The tool's own scripts and rules are read from its package, not from
    // the project.
    if (/^\s*new URL\(/.test(after)) {
      continue;
    }
    // A descriptor that openGuarded returned.
    if (m[1] === "readSync" && code.includes("openGuarded(")) {
      continue;
    }
    const line = code.slice(0, m.index).split("\n").length;
    out.push(`${rel}:${String(line)} ${m[1] ?? ""}(`);
  }
  // A namespace, a default import or a renamed import of node:fs would hide
  // a call from the pattern above.
  const hidden =
    /import\s+(?:\*\s+as\s+\w+|\w+)\s+from\s+["']node:fs(?:\/promises)?["']|import\s*\{[^}]*\bas\b[^}]*\}\s*from\s+["']node:fs(?:\/promises)?["']/;
  if (hidden.test(code)) {
    out.push(`${rel} imports node:fs as a namespace or under another name`);
  }
  return out;
}

function toolSources(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  for (const folder of folders) {
    for (const file of sources(join(repository, folder))) {
      out.push({
        rel: relative(repository, file),
        text: readFileSync(file, "utf8"),
      });
    }
  }
  return out;
}

test("no module outside the guard and the allowlist reads a file or checks a link with Node's file functions", () => {
  const found: string[] = [];
  const files = toolSources();
  for (const f of files) {
    if (!allowed.has(f.rel)) {
      found.push(...calls(f.rel, f.text));
    }
  }

  assert.ok(files.length > 300, "the sources were found");
  assert.deepEqual(
    found,
    [],
    "read project files with readGuarded, readCapped, readPrefix, openGuarded or regularSize of internal/checks/readcap.ts",
  );
});

test("every file of the allowlist exists, still calls a read or a link check, and has its reason", () => {
  const byPath = new Map(toolSources().map((f) => [f.rel, f.text]));
  for (const [rel, reason] of allowed) {
    const text = byPath.get(rel);
    assert.notEqual(text, undefined, `${rel} is gone: drop its entry`);
    assert.ok(reason.length > 10, `${rel} needs a reason`);
    assert.ok(
      calls(rel, text ?? "").length > 0,
      `${rel} has no such call any more: drop its entry`,
    );
  }
});

test("the rule sees a read, a link check and a hidden import, and lets the tool's own assets and descriptors of the guarded reader be", () => {
  const read = "import { readFileSync } from 'node:fs';\nreadFileSync(path);\n";
  assert.deepEqual(calls("internal/checks/a.ts", read), [
    "internal/checks/a.ts:2 readFileSync(",
  ]);
  for (const call of [
    "openSync(p, 'r')",
    "createReadStream(p)",
    "lstatSync(p)",
    "statSync(p)",
    "realpathSync(p)",
    "readlinkSync(p)",
  ]) {
    assert.equal(calls("a.ts", `${call};\n`).length, 1, call);
  }
  assert.equal(
    calls("a.ts", "import * as fs from 'node:fs';\n").length,
    1,
    "a namespace import",
  );
  assert.equal(
    calls("a.ts", "import { readFileSync as r } from 'node:fs';\n").length,
    1,
    "a renamed import",
  );
  assert.deepEqual(
    calls("a.ts", "const s = readFileSync(new URL('js/a.js', u));"),
    [],
  );
  assert.deepEqual(
    calls("a.ts", "// readFileSync(path) in a comment\nconst x = 1;"),
    [],
  );
  assert.deepEqual(
    calls("a.ts", "const o = openGuarded(root, rel);\nreadSync(o.fd, b);\n"),
    [],
  );
});
