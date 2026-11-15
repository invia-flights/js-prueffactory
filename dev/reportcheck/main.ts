// Command reportcheck validates a report folder the way the tests do, in this
// order: the folder holds no report.invalid.json; report.json matches the
// schema and passes the result set's consistency rules; report.schema.json
// exists and equals the schema of this build when it has the same version;
// every artifact has the size and SHA-256 the Report records and no file in
// artifacts is unlisted; report.md is not empty and names the run ID and exit
// code of report.json. It reports every problem it finds. It backs
// dev/ci-readiness.sh and is not part of the package.
//
// Three modes, one for every --format choice: without a flag the folder
// holds report.json and report.md (--format json,markdown, the default);
// -json-only expects no report.md (--format json); -markdown-only expects no
// report.json and checks report.md and the artifacts it lists (--format
// markdown).
//
//   node dev/reportcheck/main.ts [-json-only | -markdown-only] <report-folder>
//
// Exit code 0: valid; 1: problems, one "reportcheck: <problem>" line each on
// stderr; 2: usage error.
import { lstatSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import type { Writable } from "node:stream";

import { stat } from "../../internal/gocompat/filepath.ts";
import { ErrHelp, FlagSet } from "../../internal/gocompat/flag.ts";
import { readFile } from "../../internal/gocompat/os.ts";
import { validate as validateRules } from "../../internal/resultset/validate.ts";
import { validate as validateSchema } from "../../internal/schema/schema.ts";
import { isEntryScript } from "../entry_script.ts";
import { decodeSet } from "./decode.ts";
import { errorMessage } from "../../internal/gocompat/errors.ts";
import { appendAll } from "../../internal/gocompat/append.ts";
import type { Set } from "../../internal/resultset/types.ts";
import {
  artifacts,
  invalidReport,
  markdownFile,
  markdownOnly,
  schemaFile,
} from "./folder.ts";

/**
 * check returns the problems found in the report folder dir, where both
 * report.json and report.md are expected. An empty result means the Report
 * is valid.
 */
export function check(dir: string): string[] {
  return checkFiles(dir, true);
}

/**
 * checkFiles is check where report.md is only expected when markdown is
 * true, for a folder that a Run with --format json wrote.
 */
export function checkFiles(dir: string, markdown: boolean): string[] {
  const problems = invalidReport(dir);
  const names = markdown ? ["report.json", "report.md"] : ["report.json"];
  for (const name of names) {
    if (!isRegular(join(dir, name))) {
      problems.push(`${name} is missing from ${dir}`);
    }
  }
  const set = checkReport(dir, problems);
  appendAll(problems, schemaFile(dir));
  if (set !== undefined) {
    appendAll(problems, artifacts(dir, set));
    if (markdown && isRegular(join(dir, "report.md"))) {
      appendAll(problems, markdownFile(dir, set));
    }
  }
  if (!markdown && lstatExists(join(dir, "report.md"))) {
    problems.push(
      `report.md is in ${dir}, but a folder of a Run with --format json holds none`,
    );
  }
  return problems;
}

// checkReport adds the problems of report.json to problems and returns the
// Report when it could be read, so that the other files are held against it.
// A Report that breaks a rule is returned too; one that breaks the schema or
// cannot be decoded is not.
function checkReport(dir: string, problems: string[]): Set | undefined {
  let data: Uint8Array;
  try {
    data = readFile(join(dir, "report.json"));
  } catch {
    return undefined;
  }
  const schemaProblems = validateSchema(data);
  if (schemaProblems.length > 0) {
    appendAll(problems, schemaProblems);
    return undefined;
  }
  let set: Set;
  try {
    set = decodeSet(data);
  } catch (err) {
    problems.push(`report.json cannot be read: ${errorMessage(err)}`);
    return undefined;
  }
  appendAll(problems, validateRules(set));
  return set;
}

// lstatExists is true when anything, a link included, is at path.
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isRegular(path: string): boolean {
  try {
    return stat(path).isFile();
  } catch {
    return false;
  }
}

const usage =
  "usage: reportcheck [-json-only | -markdown-only] <report-folder>\n";

/**
 * main runs the command with the arguments after the program name and
 * returns the exit code. Like Go's flag package with ExitOnError, -h asks
 * for the usage and exits 0.
 */
export function main(args: readonly string[], stderr: Writable): number {
  const flags = new FlagSet();
  const jsonOnly = flags.bool("json-only", false);
  const markdownOnlyMode = flags.bool("markdown-only", false);
  try {
    flags.parse(args);
  } catch (err) {
    if (err === ErrHelp) {
      stderr.write(usage);
      return 0;
    }
    stderr.write(`${errorMessage(err)}\n${usage}`);
    return 2;
  }
  const rest = flags.args();
  const [dir] = rest;
  if (rest.length !== 1 || dir === undefined) {
    stderr.write(usage);
    return 2;
  }
  if (jsonOnly.value && markdownOnlyMode.value) {
    stderr.write(
      `reportcheck: -json-only and -markdown-only exclude each other\n${usage}`,
    );
    return 2;
  }
  const problems = markdownOnlyMode.value
    ? markdownOnly(dir)
    : checkFiles(dir, !jsonOnly.value);
  for (const p of problems) {
    stderr.write(`reportcheck: ${p}\n`);
  }
  return problems.length > 0 ? 1 : 0;
}

if (isEntryScript(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2), process.stderr);
}
