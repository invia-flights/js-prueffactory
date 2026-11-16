"use strict";
// Embedded helper of the modules.cycles Check. It runs the toolset's
// dependency-cruiser with our own rule file on a list of files and prints a
// short JSON document on stdout, so that a large project's full module graph
// never has to travel through the Report.
//
// Input:  { depcruise, config, root, files: [relative path] }
// Output: { version, total_cruised, violations: [{ rule, from, to, specifier, cycle: [path] }],
//           unresolved: [{ from, module }], edges: { from: [to] },
//           unparsed: [path], unparsed_total, error?, unreadable?, raw? }
//
// `error` says that the run failed. `unreadable` says that it ended and wrote a
// report that is no JSON ("not_json") or JSON of another shape than the one read
// below ("other_shape"); `raw` then holds the start of the report. The report
// is the tool's answer, and it says nothing about the code.
//
// dependency-cruiser reads a TypeScript file with the toolset's TypeScript,
// whose parser recovers from a syntax error and returns the imports it still
// saw. A file that the parser had to recover in, or that cannot be read, is
// in `unparsed`: what it imports may be missing from the graph.
//
// The names in `files` come from the project. dependency-cruiser reads its
// arguments as globs, and the Check only passes names that are not globs. The
// `./` prefix and `--` keep a name such as "-x.js" from ever reading as an
// option. The names do not travel on a command line, whose length the system
// limits: they are a file in a folder of ours, and file-list-tool.js (in the
// folder of this script) starts the tool with them as its arguments. The tool reads no configuration of the project: the rule file is
// ours, and only package.json (for the dependency types) and the installed
// dependencies are looked at.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "depcruise-"));
const outFile = path.join(work, "report.json");

// The start of an unreadable report goes to the Check outside the container,
// which redacts it and keeps less.
const maxRawReport = 4 * 1024 * 1024;

// Unresolved imports are reported once per specifier, and at most this many.
const maxUnresolved = 500;
// The files that could not be parsed are named up to this many; the count is
// complete.
const maxUnparsed = 500;

function finish(doc) {
  fs.rmSync(work, { recursive: true, force: true });
  process.stdout.write(JSON.stringify(doc));
}

// A symbolic link may point anywhere, and the file it names is listed anyway.
const files = input.files.filter((f) => {
  try {
    return !fs.lstatSync(path.join(input.root, f)).isSymbolicLink();
  } catch {
    return false;
  }
});

const listFile = path.join(work, "files.json");
fs.writeFileSync(listFile, JSON.stringify(files.map((f) => "./" + f)));

const run = spawnSync(
  process.execPath,
  [
    path.join(__dirname, "file-list-tool.js"),
    listFile,
    input.depcruise,
    "--config",
    input.config,
    "--output-type",
    "json",
    "--output-to",
    outFile,
    "--",
  ],
  {
    cwd: input.root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 9 * 60 * 1000,
    env: { ...process.env, NO_COLOR: "1" },
  },
);

const empty = { version: "", total_cruised: 0, violations: [], unresolved: [] };
if (
  run.error ||
  run.status === null ||
  (run.status !== 0 && !fs.existsSync(outFile))
) {
  finish({
    ...empty,
    error: String(
      (run.error && run.error.message) ||
        run.stderr ||
        run.stdout ||
        "exit " + run.status,
    )
      .trim()
      .slice(-600),
  });
  return;
}

let text;
try {
  text = fs.readFileSync(outFile, "utf8");
} catch (e) {
  finish({
    ...empty,
    error: "cannot read the dependency-cruiser report: " + e.message,
  });
  return;
}
let report;
try {
  report = JSON.parse(text);
} catch {
  finish({
    ...empty,
    unreadable: "not_json",
    raw: text.slice(0, maxRawReport),
  });
  return;
}
if (!reportHasShape(report)) {
  finish({
    ...empty,
    unreadable: "other_shape",
    raw: text.slice(0, maxRawReport),
  });
  return;
}

const summary = report.summary || {};
const violations = [];
for (const v of summary.violations || []) {
  violations.push({
    rule: (v.rule && v.rule.name) || "",
    from: v.from,
    to: v.to,
    specifier: v.unresolvedTo || "",
    cycle: (v.cycle || []).map((c) => c.name),
  });
}

const seen = new Set();
const unresolved = [];
const edges = {};
for (const m of report.modules || []) {
  for (const d of m.dependencies || []) {
    // An import of one of the package's own files, a lazy require inside a
    // function included: the Check follows these from the entry points.
    if (
      !d.couldNotResolve &&
      (d.dependencyTypes || []).includes("local") &&
      typeof d.resolved === "string"
    ) {
      (edges[m.source] = edges[m.source] || []).push(d.resolved);
    }
    if (!d.couldNotResolve || d.module.startsWith(".") || seen.has(d.module))
      continue;
    seen.add(d.module);
    if (unresolved.length < maxUnresolved)
      unresolved.push({ from: m.source, module: d.module });
  }
}

// unparsedTypeScript parses the TypeScript files of the list with the
// TypeScript that dependency-cruiser itself uses (the one next to it in the
// toolset) and returns the ones with a syntax error or that cannot be read,
// the first maxUnparsed of them, and how many there are. Without that
// TypeScript, none of them was read.
function unparsedTypeScript(list) {
  let ts = null;
  try {
    ts = require("node:module").createRequire(input.depcruise)("typescript");
  } catch {
    // Every TypeScript file counts as not parsed below.
  }
  const found = [];
  let total = 0;
  for (const f of list) {
    if (!/\.(ts|mts|cts|tsx)$/.test(f)) continue;
    let bad = ts === null;
    if (!bad) {
      try {
        const text = fs.readFileSync(path.join(input.root, f), "utf8");
        const source = ts.createSourceFile(
          f,
          text,
          ts.ScriptTarget.Latest,
          false,
        );
        // parseDiagnostics is not in the public typings of TypeScript; the
        // toolset test of this helper fails for a TypeScript that has none.
        bad = (source.parseDiagnostics || []).length > 0;
      } catch {
        bad = true;
      }
    }
    if (bad) {
      total++;
      if (found.length < maxUnparsed) found.push(f);
    }
  }
  return [found, total];
}

const [unparsed, unparsedTotal] = unparsedTypeScript(files);

finish({
  version: (summary.environment && summary.environment.version) || "",
  total_cruised: summary.totalCruised || 0,
  violations,
  unresolved,
  edges,
  unparsed,
  unparsed_total: unparsedTotal,
});

// reportHasShape says whether a parsed report is the document that is read
// above: the summary with its violations and the list of modules with their
// dependencies.
function reportHasShape(report) {
  const isObject = (v) =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(report) || !isObject(report.summary)) return false;
  const summary = report.summary;
  if (!Array.isArray(summary.violations)) return false;
  if (
    summary.totalCruised !== undefined &&
    typeof summary.totalCruised !== "number"
  )
    return false;
  if (!summary.violations.every(isObject)) return false;
  if (!Array.isArray(report.modules)) return false;
  return report.modules.every(
    (m) =>
      isObject(m) &&
      typeof m.source === "string" &&
      (m.dependencies === undefined ||
        (Array.isArray(m.dependencies) &&
          m.dependencies.every(
            (d) => isObject(d) && typeof d.module === "string",
          ))),
  );
}
