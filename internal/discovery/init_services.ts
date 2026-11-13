import { join as joinPath } from "node:path";

import { clean, ext, isAbs } from "../gocompat/path.ts";
import { type ComposeService, startable } from "./compose.ts";
import type { Package, Project } from "./discovery.ts";
import type { Steps } from "./steps.ts";
import { readMain, readScripts } from "./testfiles.ts";
import { splitSteps } from "./testchain.ts";
import { assignment } from "./testcommand.ts";

// An Init service is a compose service the Run does not start that prepares a
// Service the Run does start (it creates the schema, loads seed data) with an
// image that is the project's own, and whose command ends by itself. The
// Suites that may use the prepared Service fail for a reason of the Run's
// environment, which the Run cannot provide yet. Discovery only finds them;
// it reads files and runs nothing.
//
// A command that does not end by itself is no preparation step: a server, a
// watcher, a worker, a test container. Discovery therefore classifies the
// command of every compose service the Run does not start (ServiceClass) and
// takes a service for an Init service only with evidence that its command
// ends by itself (InitEvidence). A class that excludes the service wins over
// any evidence.

/**
 * InitCriterion says why a compose service's image counts as the project's
 * own. Any one of them is enough.
 */
export type InitCriterion =
  // The service has a `build:` section.
  | "build_section"
  // It names the same image as a compose service that has a `build:` section.
  | "image_of_build_service"
  // It names the same image as the compose service that runs a package's
  // start command.
  | "image_of_start_service"
  // Its command is `npm run <script>`, `npm start` or `node <file>`, and the
  // script or file belongs to a package of the project.
  | "package_command";

/**
 * initCriterionText says in words why the image counts as the project's own,
 * for a sentence like "its image is the project's own because <text>".
 */
export function initCriterionText(c: InitCriterion): string {
  switch (c) {
    case "build_section":
      return "the service has a build section";
    case "image_of_build_service":
      return "it names the image of a service that has a build section";
    case "image_of_start_service":
      return "it names the image of the service that runs the package's start command";
    case "package_command":
      return "its command runs a script or a file of a package of the project";
  }
}

/**
 * InitEvidence says why a command is taken for one that ends by itself. These
 * are the only four kinds; the words are fixed (see initEvidenceText).
 */
export type InitEvidence =
  // Another compose service waits for it with the `depends_on` condition
  // service_completed_successfully.
  | "completed_successfully"
  // A segment of the npm script name is one of preparationSegments, or its
  // first segment is `db`.
  | "script_name"
  // The file of its `node` command, or a folder of it, has such a segment.
  | "file_name"
  // The text of its npm script starts a tool of migrationTools.
  | "migration_tool";

/** initEvidenceText says in fixed words why a command ends by itself. */
export function initEvidenceText(e: InitEvidence): string {
  switch (e) {
    case "completed_successfully":
      return "another service waits for it with service_completed_successfully";
    case "script_name":
      return "the npm script name has a segment of a preparation step";
    case "file_name":
      return "the file or a folder of the node command has a segment of a preparation step";
    case "migration_tool":
      return "the npm script starts a migration tool";
  }
}

/**
 * ServiceClass is how Discovery classified the command of a compose service
 * the Run does not start, in fixed words (see initClassText).
 */
export type ServiceClass =
  // The service runs the application itself: `npm start`, a script named
  // `start`, `serve`, `dev`, `watch` or `worker` with or without a suffix,
  // `node .`, `node <folder>`, `node <file without extension>`, `node
  // --watch`, the package's own start file, or a `build:` service without a
  // command. Excluded from the Init services.
  | "application"
  // The service runs the project's tests: `npm test`, `npm run test` or a
  // script whose first segment is `test`. Excluded.
  | "test_runner"
  // The tool does not read the command as `npm run <script>` or `node
  // <file>`: a `sh -c` line, a shell script, an entrypoint script, a wait
  // wrapper, nodemon, pm2, yarn, pnpm, or no command at all. Excluded.
  | "not_classified"
  // A readable command with evidence that it ends by itself, and the other
  // conditions hold: an Init service.
  | "init_service"
  // A readable command with evidence, but the service prepares no started
  // Service or its image is not the project's own.
  | "no_preparation"
  // A readable command and no evidence that it ends by itself.
  | "no_evidence";

/** initClassText says in fixed words what a class means for the Init services. */
export function initClassText(c: ServiceClass): string {
  switch (c) {
    case "application":
      return "Not an Init service: its command runs the application";
    case "test_runner":
      return "Not an Init service: its command runs the project's tests";
    case "not_classified":
      return "Not an Init service: its command is not read as an npm script or a node file, so it is not classified";
    case "init_service":
      return "Init service";
    case "no_preparation":
      return "Not an Init service: its command ends by itself, but it prepares no Service the Run starts with the project's own image";
    case "no_evidence":
      return "Not an Init service: no evidence was found that its command ends by itself";
  }
}

/** ServiceClassification is the class of one compose service the Run does not start. */
export interface ServiceClassification {
  name: string;
  class: ServiceClass;
  /**
   * evidence is the evidence that the command ends by itself, in the order of
   * InitEvidence. It is empty for the three excluded classes and for
   * no_evidence.
   */
  evidence: InitEvidence[];
  /**
   * possiblyPrepares names the Services the Run starts that the service might
   * prepare while the tool could not tell. It is set only for the classes
   * not_classified and no_evidence, and only when the service has the
   * project's own image and `depends_on` a started Service. Such a service
   * marks nothing; the Report lists it with the Limitation
   * possible_init_service. Empty for every other service.
   */
  possiblyPrepares: string[];
}

// InitService is one Init service of the project's compose files.
export interface InitService {
  // name is the compose service name.
  name: string;
  // file is the compose file that first names the service, relative to the
  // project root.
  file: string;
  // command is what the service runs, entrypoint and command as they read,
  // or "" when the compose files name none.
  command: string;
  // prepares names the Services the Run starts that the service waits for
  // (its `depends_on`), sorted. There is at least one.
  prepares: string[];
  // criteria lists every reason the image counts as the project's own, in
  // the order of InitCriterion.
  criteria: InitCriterion[];
  // evidence lists why the command ends by itself, in the order of
  // InitEvidence. There is at least one.
  evidence: InitEvidence[];
  // package is the path of the package whose script or file the command
  // runs, when the criterion package_command holds, otherwise "".
  package: string;
}

// InitCommand is a command of the shapes the Run can read as the project's
// own: an npm script (`npm run <script>`, `npm start`) or a JavaScript file
// run by `node`.
export type InitCommand =
  | { readonly kind: "npm-script"; readonly script: string }
  | { readonly kind: "node-file"; readonly file: string };

// nodeOptionsWithValue are the options of `node` that take the next word as
// their value.
const nodeOptionsWithValue = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "-C",
  "--conditions",
]);

// nodeOptionsWithoutFile are the options after which `node` runs no file
// that the project owns: inline code, a syntax check, a REPL, the test runner.
const nodeOptionsWithoutFile = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-i",
  "--interactive",
  "--test",
]);

const javaScriptExtensions = new Set([".js", ".cjs", ".mjs"]);

/**
 * initCommandOf reads the words of a command as an npm script or a
 * JavaScript file of `node`: `npm run <script>`, `npm run-script <script>`,
 * `npm start`, `npm test` and `node [options] <file>`, with options in front of the
 * script or the file. Anything else, `sh -c` included, is null, and so are
 * unknown words (null).
 */
export function initCommandOf(
  words: readonly string[] | null,
): InitCommand | null {
  const first = words?.[0];
  if (words === null || first === undefined) return null;
  if (first === "npm") return npmCommand(words);
  if (first === "node") return nodeCommand(words);
  return null;
}

function npmCommand(words: readonly string[]): InitCommand | null {
  let i = 1;
  const skipOptions = () => {
    while (words[i]?.startsWith("-") === true) i++;
  };
  skipOptions();
  const sub = words[i];
  if (sub === "start" || sub === "test") {
    return { kind: "npm-script", script: sub };
  }
  if (sub !== "run" && sub !== "run-script") return null;
  i++;
  skipOptions();
  const script = words[i];
  if (script === undefined || script === "") return null;
  return { kind: "npm-script", script };
}

// NodeLine is what a `node` command line runs: the first word that is no
// option (null when there is none, or when an option runs no file the project
// owns), and whether an option watches the file.
interface NodeLine {
  target: string | null;
  watch: boolean;
}

function nodeLine(words: readonly string[]): NodeLine {
  let watch = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (!w.startsWith("-")) return { target: w, watch };
    if (w.startsWith("--watch")) watch = true;
    if (nodeOptionsWithoutFile.has(w)) return { target: null, watch };
    if (nodeOptionsWithValue.has(w)) i++;
  }
  return { target: null, watch };
}

function nodeCommand(words: readonly string[]): InitCommand | null {
  const file = nodeLine(words).target;
  if (file === null || !javaScriptExtensions.has(ext(file))) return null;
  return { kind: "node-file", file };
}

// PackageFacts is what the detection needs of a package, read once.
interface PackageFacts {
  path: string;
  scripts: ReadonlyMap<string, string>;
  // startFiles are the files the package starts with: its `main` and the
  // file its `start` script runs with node.
  startFiles: ReadonlySet<string>;
}

function packageFacts(root: string, pkg: Package): PackageFacts {
  const dir = joinPath(root, pkg.path);
  const scripts = readScripts(root, dir);
  const startFiles = new Set<string>();
  const main = readMain(root, dir);
  if (main !== "") startFiles.add(clean(main));
  const start = commandOfScript(scripts.get("start") ?? "");
  if (start?.kind === "node-file") startFiles.add(clean(start.file));
  return { path: pkg.path, scripts, startFiles };
}

// PathIndex answers where a path of a `node` command leads, for all packages
// at once, so that the work grows with the files and not with the product of
// files and services.
interface PathIndex {
  // files maps a path inside a package to the first package that has the
  // file.
  files: Map<string, PackageFacts>;
  // folders holds every folder that has a file below it, by its path inside
  // a package.
  folders: Set<string>;
}

function addToIndex(index: PathIndex, facts: PackageFacts, pkg: Package): void {
  for (const { packageRel: f } of pkg.files) {
    if (!index.files.has(f)) index.files.set(f, facts);
    for (let at = f.lastIndexOf("/"); at > 0; at = f.lastIndexOf("/", at - 1)) {
      const folder = f.slice(0, at);
      if (index.folders.has(folder)) break;
      index.folders.add(folder);
    }
  }
}

// stepsOfScript reads a package.json script as the commands between `&&`,
// each with the `VAR=value` assignments in front of it left out. It is empty
// when the script needs a shell for more than that.
function stepsOfScript(script: string): string[][] {
  const { steps, problem } = splitSteps(script);
  if (problem !== "") return [];
  const out: string[][] = [];
  for (const step of steps) {
    const at = step.words.findIndex((w) => !assignment.test(w));
    if (at >= 0) out.push(step.words.slice(at));
  }
  return out;
}

// commandOfScript reads a package.json script that is one plain command, with
// the `VAR=value` assignments in front of it left out.
function commandOfScript(script: string): InitCommand | null {
  const steps = stepsOfScript(script);
  const step = steps[0];
  return steps.length !== 1 || step === undefined ? null : initCommandOf(step);
}

// pathCandidates lists the paths inside a package that the path of a `node`
// command can mean. A relative path is the path inside the package. An
// absolute path is a path inside the container, where the project sits at an
// unknown place, so every tail of it counts, the longest first.
function pathCandidates(file: string): string[] {
  const path = clean(file);
  const candidates: string[] = [];
  if (isAbs(path)) {
    const parts = path.split("/").filter((p) => p !== "");
    for (let i = 0; i < parts.length; i++) {
      candidates.push(parts.slice(i).join("/"));
    }
  } else if (path !== ".." && !path.startsWith("../")) {
    candidates.push(path);
  }
  return candidates;
}

// fileInPackage finds the package that holds the file a `node` command runs.
function fileInPackage(
  index: PathIndex,
  file: string,
): { pkg: PackageFacts; rel: string } | null {
  for (const rel of pathCandidates(file)) {
    const pkg = index.files.get(rel);
    if (pkg !== undefined) return { pkg, rel };
  }
  return null;
}

const resolvedExtensions = [...javaScriptExtensions, ".json", ".node"];

// nodeResolves says whether `node <path>` finds something to run the way Node
// resolves a path without a JavaScript extension: a file with an extension
// added, or a folder (its package.json `main` or its index file).
function nodeResolves(index: PathIndex, file: string): boolean {
  return pathCandidates(file).some(
    (rel) =>
      index.folders.has(rel) ||
      resolvedExtensions.some((e) => index.files.has(rel + e)),
  );
}

// preparationSegments are the segments of a script or file name that mark a
// step that prepares something and ends.
const preparationSegments = new Set([
  "migrate",
  "migration",
  "migrations",
  "seed",
  "seeds",
  "setup",
  "init",
  "bootstrap",
  "provision",
  "fixtures",
  "schema",
]);

// Script names are split at `:`, `-` and `_`; the names of files and folders
// at the dot too.
const scriptSeparators = /[:_-]/;
const fileSeparators = /[._:-]/;

// preparationName says whether a name has a segment of preparationSegments,
// or its first segment is `db`.
function preparationName(name: string, separators: RegExp): boolean {
  const segments = name.split(separators);
  return (
    segments[0] === "db" || segments.some((s) => preparationSegments.has(s))
  );
}

// migrationTools are the command line programs of the migration tools whose
// commands end by themselves: knex, Sequelize, Prisma, TypeORM,
// node-pg-migrate, db-migrate and migrate-mongo.
const migrationTools = new Set([
  "knex",
  "sequelize",
  "sequelize-cli",
  "prisma",
  "typeorm",
  "typeorm-ts-node-commonjs",
  "typeorm-ts-node-esm",
  "node-pg-migrate",
  "db-migrate",
  "migrate-mongo",
]);

// startsMigrationTool says whether the text of an npm script starts with a
// migration tool, after assignments and an `npx`.
function startsMigrationTool(script: string): boolean {
  const first = stepsOfScript(script)[0];
  if (first === undefined) return false;
  let i = 0;
  if (first[0] === "npx") {
    i = 1;
    while (first[i]?.startsWith("-") === true) i++;
  }
  const program = first[i] ?? "";
  return migrationTools.has(program.slice(program.lastIndexOf("/") + 1));
}

// applicationScriptNames are the first segments of the names of scripts that
// run the application itself: scripts named `start`, `serve`, `dev`, `watch`
// and `worker` with or without a suffix.
const applicationScriptNames = new Set([
  "start",
  "serve",
  "dev",
  "watch",
  "worker",
]);

// words are the arguments the service runs with: its entrypoint followed by
// its command, or null when either is not known.
function effectiveWords(s: ComposeService): string[] | null {
  const parts = [s.entrypoint, s.command].filter((c) => c !== null);
  if (parts.some((c) => c.words === null)) return null;
  return parts.flatMap((c) => c.words ?? []);
}

function effectiveText(s: ComposeService): string {
  return [s.entrypoint, s.command]
    .filter((c) => c !== null)
    .map((c) => c.text)
    .join(" ");
}

// normalizedImage makes the images `name` and `name:latest` equal.
function normalizedImage(image: string): string {
  const slash = image.lastIndexOf("/");
  const tagged = image.slice(slash + 1).includes(":") || image.includes("@");
  return tagged ? image : image + ":latest";
}

// ImageGroup holds services by the image they name.
type ImageGroup = Map<string, ComposeService[]>;

function groupByImage(services: readonly ComposeService[]): ImageGroup {
  const group: ImageGroup = new Map();
  for (const s of services) {
    if (s.declared === "") continue;
    const key = normalizedImage(s.declared);
    const list = group.get(key);
    if (list === undefined) group.set(key, [s]);
    else list.push(s);
  }
  return group;
}

// namesImageOf says whether another service of the group names the image of s.
function namesImageOf(group: ImageGroup, s: ComposeService): boolean {
  if (s.declared === "") return false;
  const same = group.get(normalizedImage(s.declared)) ?? [];
  return same.some((o) => o !== s);
}

// Reading is what the classification of one command found: an excluded
// class, or a readable command with the evidence that it ends by itself
// (none when there is none).
type Reading =
  | { class: "application" | "test_runner" | "not_classified" }
  | { class: "readable"; evidence: InitEvidence[] };

const application: Reading = { class: "application" };
const notClassified: Reading = { class: "not_classified" };

/**
 * InitAnalysis is what findInitServices found: the Init services, and the
 * class of every compose service the Run does not start.
 */
export interface InitAnalysis {
  initServices: InitService[];
  classes: ServiceClassification[];
}

/**
 * findInitServices classifies the command of every compose service the Run
 * does not start (see ServiceClass) and finds the Init services among them:
 * the services that depend on a Service the Run does start, whose image is the
 * project's own (see InitCriterion), whose command is none of the excluded
 * classes and has evidence that it ends by itself (see InitEvidence). It is a
 * heuristic over the compose files, the package manifests and the file names.
 *
 * An excluded class wins over any evidence. The application is the service
 * that runs `npm start`, a script named `start`, `serve`, `dev`, `watch` or
 * `worker` with or without a suffix, `node .`, `node <folder>`, `node <file
 * without extension>`, `node --watch`, the package's main or start file, or a
 * `build:` service without a command. Its image still counts as the
 * project's own for the others.
 */
export function* findInitServices(
  root: string,
  proj: Project,
): Steps<InitAnalysis> {
  const index: PathIndex = { files: new Map(), folders: new Set() };
  // scriptOwner maps a script name to the first package that has it.
  const scriptOwner = new Map<string, PackageFacts>();
  for (const p of proj.packages) {
    const facts = packageFacts(root, p);
    for (const name of facts.scripts.keys()) {
      if (!scriptOwner.has(name)) scriptOwner.set(name, facts);
    }
    addToIndex(index, facts, p);
    yield;
  }
  const byName = new Map(proj.services.map((s) => [s.name, s]));
  // awaited holds the services another service waits for until they have
  // ended with exit code 0.
  const awaited = new Set<string>();
  for (const s of proj.services) {
    for (const d of s.waitsForCompletion) {
      if (d !== s.name) awaited.add(d);
    }
  }

  // packageOf is the package a command's script or file belongs to, or null.
  const packageOf = (cmd: InitCommand | null): PackageFacts | null => {
    if (cmd === null) return null;
    if (cmd.kind === "npm-script") {
      return scriptOwner.get(cmd.script) ?? null;
    }
    return fileInPackage(index, cmd.file)?.pkg ?? null;
  };

  // readable is the reading of a command that is none of the excluded
  // classes: the evidence it has in the order of InitEvidence.
  const readable = (
    s: ComposeService,
    scriptName: boolean,
    inFile: boolean,
    byTool: boolean,
  ): Reading => {
    const evidence: InitEvidence[] = [];
    if (awaited.has(s.name)) evidence.push("completed_successfully");
    if (scriptName) evidence.push("script_name");
    if (inFile) evidence.push("file_name");
    if (byTool) evidence.push("migration_tool");
    return { class: "readable", evidence };
  };

  const readNpm = (s: ComposeService, script: string): Reading => {
    const first = script.split(scriptSeparators)[0] ?? "";
    if (first === "test") return { class: "test_runner" };
    if (applicationScriptNames.has(first)) return application;
    const text = scriptOwner.get(script)?.scripts.get(script);
    return readable(
      s,
      preparationName(script, scriptSeparators),
      false,
      text !== undefined && startsMigrationTool(text),
    );
  };

  const readNode = (s: ComposeService, words: readonly string[]): Reading => {
    const { target, watch } = nodeLine(words);
    if (watch) return application;
    if (target === null) return notClassified;
    if (target === "." || target === "./") return application;
    const extension = ext(target);
    if (extension === "") {
      return nodeResolves(index, target) ? application : notClassified;
    }
    if (!javaScriptExtensions.has(extension)) return notClassified;
    const found = fileInPackage(index, target);
    if (found?.pkg.startFiles.has(found.rel) === true) return application;
    // The path inside the package when the project has the file, the path as
    // written for a relative one, and the file name alone for a path inside
    // the container that no file of the project answers.
    const path = clean(target);
    const named =
      found?.rel ?? (isAbs(path) ? (path.split("/").pop() ?? "") : path);
    const names = named.split("/");
    const last = names.pop() ?? "";
    names.push(last.slice(0, last.length - ext(last).length));
    return readable(
      s,
      false,
      names.some((n) => preparationName(n, fileSeparators)),
      false,
    );
  };

  const read = (s: ComposeService): Reading => {
    if (s.command === null && s.entrypoint === null) {
      return s.build ? application : notClassified;
    }
    const words = effectiveWords(s);
    const first = words?.[0];
    if (words === null || first === undefined) return notClassified;
    if (first === "node") return readNode(s, words);
    if (first !== "npm") return notClassified;
    const cmd = initCommandOf(words);
    return cmd?.kind === "npm-script" ? readNpm(s, cmd.script) : notClassified;
  };

  const readings = new Map(proj.services.map((s) => [s.name, read(s)]));
  const builders = groupByImage(proj.services.filter((s) => s.build));
  const applications = groupByImage(
    proj.services.filter((s) => readings.get(s.name)?.class === "application"),
  );

  const initServices: InitService[] = [];
  const classes: ServiceClassification[] = [];
  for (const s of proj.services) {
    if (s.notStarted === null) continue;
    const reading = readings.get(s.name) ?? notClassified;
    const prepares = s.dependsOn.filter((d) => {
      const target = byName.get(d);
      return target !== undefined && d !== s.name && startable(target);
    });
    const criteria: InitCriterion[] = [];
    if (s.build) criteria.push("build_section");
    if (namesImageOf(builders, s)) {
      criteria.push("image_of_build_service");
    }
    if (namesImageOf(applications, s)) {
      criteria.push("image_of_start_service");
    }
    const owner = packageOf(initCommandOf(effectiveWords(s)));
    if (owner !== null) criteria.push("package_command");
    const preparing = prepares.length > 0 && criteria.length > 0;

    if (reading.class !== "readable") {
      classes.push({
        name: s.name,
        class: reading.class,
        evidence: [],
        possiblyPrepares:
          reading.class === "not_classified" && preparing ? prepares : [],
      });
      continue;
    }
    const evidence = reading.evidence;
    if (evidence.length === 0) {
      classes.push({
        name: s.name,
        class: "no_evidence",
        evidence,
        possiblyPrepares: preparing ? prepares : [],
      });
      continue;
    }
    if (!preparing) {
      classes.push({
        name: s.name,
        class: "no_preparation",
        evidence,
        possiblyPrepares: [],
      });
      continue;
    }

    classes.push({
      name: s.name,
      class: "init_service",
      evidence,
      possiblyPrepares: [],
    });
    initServices.push({
      name: s.name,
      file: s.definedIn,
      command: effectiveText(s),
      prepares,
      criteria,
      evidence,
      package: owner?.path ?? "",
    });
  }
  return { initServices, classes };
}
