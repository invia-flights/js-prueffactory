// The checks of reportcheck that look past report.json at the rest of the
// report folder: the file of a failed Report, the schema file, the artifacts
// and report.md. Each function returns its problems, one text per problem,
// and never throws.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { errorMessage } from "../../internal/gocompat/errors.ts";
import { sortStrings } from "../../internal/gocompat/strings.ts";
import { SchemaVersion, type Set } from "../../internal/resultset/types.ts";
import { FileName, report } from "../../internal/schema/schema.ts";

/** InvalidFile is the name of the file the writer keeps a failed Report in. */
const InvalidFile = "report.invalid.json";

/** ArtifactsFolder is the folder below the report folder that holds artifacts. */
const ArtifactsFolder = "artifacts";

function lstat(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** invalidReport says so when the folder holds a Report that failed its validation. */
export function invalidReport(dir: string): string[] {
  if (lstat(join(dir, InvalidFile)) === undefined) {
    return [];
  }
  return [
    `${InvalidFile} is in ${dir}: a Run kept a Report that failed its own validation there`,
  ];
}

/**
 * schemaFile checks report.schema.json: it exists, and when it is the schema
 * of the version this build ships, it equals the shipped schema byte for
 * byte. A schema of another version is the schema of another build and is
 * only read.
 */
export function schemaFile(dir: string): string[] {
  const path = join(dir, FileName);
  if (!lstat(path)?.isFile()) {
    return [`${FileName} is missing from ${dir}`];
  }
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (err) {
    return [`${FileName} cannot be read: ${errorMessage(err)}`];
  }
  const version = versionOf(data);
  if (version === undefined) {
    return [`${FileName} is not valid JSON`];
  }
  if (version === SchemaVersion && !data.equals(report())) {
    return [
      `${FileName} differs from the schema of this build, which has the same version ${SchemaVersion}`,
    ];
  }
  return [];
}

// versionOf is the Report version a schema document pins, "" when it pins
// none, and undefined when the document is not JSON.
function versionOf(data: Buffer): string | undefined {
  try {
    const doc = JSON.parse(data.toString("utf8")) as {
      properties?: { schema_version?: { const?: unknown } };
    } | null;
    const v = doc?.properties?.schema_version?.const;
    return typeof v === "string" ? v : "";
  } catch {
    return undefined;
  }
}

/**
 * artifacts checks every artifact of the Report against the folder: the file
 * exists below dir, is a plain file, and has the size and SHA-256 the Report
 * records; and the artifacts folder holds no file the Report does not list.
 * A path that leaves the folder, or that passes through a link, is a problem
 * and is never opened.
 */
export function artifacts(dir: string, set: Set): string[] {
  const problems: string[] = [];
  const listed = new globalThis.Set<string>();
  for (const a of set.artifacts) {
    listed.add(a.path);
    const problem = artifactProblem(dir, a.path, a.size, a.sha256);
    if (problem !== "") {
      problems.push(problem);
    }
  }
  const unlisted: string[] = [];
  for (const rel of filesBelow(dir)) {
    if (!listed.has(rel)) {
      unlisted.push(`${rel} is in ${dir} but the Report does not list it`);
    }
  }
  return [...problems, ...sortStrings(unlisted)];
}

// artifactProblem is the problem of one artifact entry, "" when it is fine.
function artifactProblem(
  dir: string,
  path: string,
  size: number,
  sha256: string,
): string {
  const segments = path.split("/");
  if (path.startsWith("/") || segments.includes("..")) {
    return `${path} leaves the report folder`;
  }
  if (segments.some((s) => s === "" || s === "." || s.includes("\0"))) {
    return `${path} is not a clean path below the report folder`;
  }
  let at = dir;
  for (const [i, segment] of segments.entries()) {
    at = join(at, segment);
    const info = lstat(at);
    if (info === undefined) {
      return `${path} is missing from ${dir}`;
    }
    const last = i === segments.length - 1;
    if (info.isSymbolicLink()) {
      return last
        ? `${path} is a link, not a file`
        : `${path} is behind a link`;
    }
    if (last ? !info.isFile() : !info.isDirectory()) {
      return `${path} is not a file`;
    }
  }
  let data: Buffer;
  try {
    data = readFileSync(at);
  } catch (err) {
    return `${path} cannot be read: ${errorMessage(err)}`;
  }
  if (data.length !== size) {
    return `${path} has ${String(data.length)} bytes, the Report says ${String(size)}`;
  }
  const have = createHash("sha256").update(data).digest("hex");
  if (have !== sha256) {
    return `${path} has the SHA-256 ${have}, the Report says ${sha256}`;
  }
  return "";
}

// filesBelow lists everything below dir/artifacts that is not a folder, as
// slash-separated paths from dir. A link is listed and not followed. The walk
// keeps its own stack, so a deep folder cannot overflow the call stack.
function filesBelow(dir: string): string[] {
  const out: string[] = [];
  if (!lstat(join(dir, ArtifactsFolder))?.isDirectory()) {
    return out;
  }
  const stack = [ArtifactsFolder];
  for (let rel = stack.pop(); rel !== undefined; rel = stack.pop()) {
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const path = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        stack.push(path);
      } else {
        out.push(path);
      }
    }
  }
  return out;
}

/**
 * markdownFile checks report.md: it is not empty and it names the run ID and
 * the exit code that report.json holds, so that the two files of a folder
 * describe the same Run.
 */
export function markdownFile(dir: string, set: Pick<Set, "run">): string[] {
  const name = "report.md";
  let text: string;
  try {
    text = readFileSync(join(dir, name), "utf8");
  } catch (err) {
    return [`${name} cannot be read: ${errorMessage(err)}`];
  }
  if (text.trim() === "") {
    return [`${name} is empty`];
  }
  const problems: string[] = [];
  // Only a line that starts at the left edge counts: quoted project text sits
  // behind the mark "| " and cannot imitate the lines of the Report.
  const lines = text.split("\n");
  const has = (start: string): boolean =>
    lines.some((l) => l.startsWith(start));
  if (!has(`- Run ID: \`${set.run.id}\``)) {
    problems.push(
      `${name} does not name the run ID ${set.run.id} of report.json`,
    );
  }
  const code = String(set.run.exit_code);
  if (!has(`**Result:** exit code ${code} (`)) {
    problems.push(
      `${name} does not say exit code ${code}, the exit code of report.json`,
    );
  }
  return problems;
}
