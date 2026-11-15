// Package discovery reads a project folder and describes it: packages, File
// classes, Contexts and what each Check can apply to. It never contacts
// Docker and never executes project code. Runs and `list-checks` share it.
// This module is the package entry: it re-exports the public API of the
// other files.
import { lstatSync, readdirSync } from "node:fs";

import { ExpectedFailure } from "../failure/failure.ts";
import { GoError, pathError } from "../gocompat/os.ts";
import { base, dir, join } from "../gocompat/path.ts";
import { compareBytes } from "../gocompat/strings.ts";
import type { Manager } from "../lockfile/detect.ts";
import { NPM } from "../lockfile/detect.ts";
import { ContextPackage, ContextProject } from "../resultset/types.ts";
import type * as resultset from "../resultset/types.ts";
import { ContainerCPUs, ContainerMemoryMB } from "../toolset/toolset.ts";
import { buildStepReason } from "./buildstep.ts";
import { Classifier, type FileClass } from "./classify.ts";
import {
  type ComposeKeysNotFollowed,
  type ComposeNotUsed,
  type ComposeProblem,
  type ComposeService,
  readCompose,
  type ServiceEnvironment,
} from "./compose.ts";
import { readDotEnv } from "./compose_env.ts";
import type { GeneratorScript } from "./generators.ts";
import { readInstallInfo } from "./install.ts";
import { PackageFolders } from "./package_folders.ts";
import type { ManifestCause } from "./manifest.ts";
import {
  findInitServices,
  type InitService,
  type ServiceClassification,
} from "./init_services.ts";
import { movedTestFiles, type TestFile, withTestFiles } from "./loadedfiles.ts";
import {
  type NodeChoice,
  newNodeChoice,
  nodeRuntimeFor,
  readNodeInfo,
} from "./nodeversion.ts";
import {
  type InitServiceRef,
  readInitServiceRefs,
  readServiceRefs,
  type ServiceRef,
} from "./service_refs.ts";
import { finish, finishAsync, type Steps } from "./steps.ts";
import type { TestSetup, Unsupported } from "./testcommand.ts";
import { readTestInfo, usesMocha } from "./testfiles.ts";
import { errorMessage } from "../gocompat/errors.ts";

export * from "./buildstep.ts";
export * from "./classify.ts";
export * from "./compose.ts";
export * from "./generators.ts";
export * from "./init_services.ts";
export * from "./jsonc.ts";
export * from "./loadedfiles.ts";
export * from "./nodetestargs.ts";
export * from "./nodetestfiles.ts";
export { logicalLines, type NodeChoice } from "./nodeversion.ts";
export * from "./service_refs.ts";
export * from "./testchain.ts";
export * from "./testcommand.ts";
export {
  type MochaArg,
  mochaConfigName,
  parseMochaArgs,
  usesMocha,
} from "./testfiles.ts";
import type { ReasonCode } from "../resultset/reason_codes.ts";

// File is one file of the project.
export interface File {
  // path is relative to the project root, with "/" separators.
  path: string;
  // packageRel is relative to the folder of its package, or path outside
  // every package.
  packageRel: string;
  class: FileClass;
  // contextID is the Context the file belongs to.
  contextID: string;
}

// DiscoveryLimitation is a gap in what Discovery read, such as a pattern it
// did not expand.
export interface DiscoveryLimitation {
  readonly reason_code: ReasonCode;
  readonly message: string;
}

// Package is a folder with a package.json outside node_modules, Test data
// and Build output.
export class Package {
  // path is relative to the project root, "." for the root package.
  path: string;
  contextID = "";
  // buildStepReason is non-empty when the package needs a build step
  // before its JavaScript can run.
  buildStepReason = "";
  // npmLockfile is the npm lockfile npm itself would use
  // ("package-lock.json" or "npm-shrinkwrap.json"), or "" without one.
  npmLockfile = "";
  // manager is the package manager the package uses, found from its
  // lockfiles and its `packageManager` field; npm when nothing says
  // otherwise.
  manager: Manager = NPM;
  // installUnsupported is set when the tool cannot install the package's
  // dependencies: another package manager, or an npm workspace. Everything
  // that needs the installed dependencies is unsupported too.
  installUnsupported: Unsupported | null = null;
  // lockfileUnsupported is set when the Checks that read the npm lockfile on
  // the host cannot: the lockfile is over 16 MiB or no regular file, or the
  // package.json is over 16 MiB. package.install and the Checks that need
  // only the installed tree are not affected by the lockfile.
  lockfileUnsupported: Unsupported | null = null;
  // manifestCause is why the package's package.json cannot be read (see
  // readManifest), or null when it can. Every part of Discovery reads the
  // manifest through that one function, so they agree on it.
  manifestCause: ManifestCause | null = null;
  // nodeChoice is the Node version and image variant the package runs on,
  // where they came from, and whether the version is unsupported.
  nodeChoice: NodeChoice = newNodeChoice();
  // tests is how the package runs its own tests, or null when it has none.
  tests: TestSetup | null = null;
  // mochaDependency is true when `mocha` is in the manifest's
  // `dependencies` or `devDependencies`. Use usesMocha for the decision.
  mochaDependency = false;
  // mochaKey is true when the manifest has a `mocha` key that holds an
  // object: a Mocha config, like a `.mocharc.*` file.
  mochaKey = false;
  // generatorScripts are the scripts schema.drift runs, in name order.
  generatorScripts: GeneratorScript[] = [];
  // serviceRefs lists the compose Services the Run does not start that the
  // package's env files or Test code refer to, one per Service. The
  // package's suites may need them.
  serviceRefs: ServiceRef[] = [];
  // initServiceRefs lists the Init services that prepare a Service the
  // package's suites may use, one per Init service (see InitServiceRef).
  initServiceRefs: InitServiceRef[] = [];
  // limitations are the gaps Discovery found in what it read for this
  // package, each with a fixed reason code and text. The Report lists them
  // and list-checks shows them next to the package's Context.
  limitations: DiscoveryLimitation[] = [];
  // files holds the files whose nearest enclosing package this is.
  files: File[] = [];

  constructor(path: string) {
    this.path = path;
  }

  // usesMocha: see usesMocha in testfiles.ts.
  usesMocha(): boolean {
    return usesMocha(this);
  }
}

// Context is a Context of the Report plus what the engine needs to use it.
// Go embeds resultset.Context; its fields are the Context's own here, and
// the JSON shapes ignore `package`.
export interface Context extends resultset.Context {
  // package is null for the project Context.
  package: Package | null;
}

// Project is the discovery result.
export class Project {
  root: string;
  packages: Package[] = [];
  // contexts holds the project Context first, then one per package in path
  // order.
  contexts: Context[] = [];
  files: File[] = [];
  // services are the services of the project's compose files, by name.
  services: ComposeService[] = [];
  // initServices are the services among them that the Run does not start
  // and that prepare a Service it does start, by name.
  initServices: InitService[] = [];
  // serviceClasses are the classes of the compose services the Run does not
  // start, by name: how Discovery read the command of each (see
  // ServiceClass).
  serviceClasses: ServiceClassification[] = [];
  // serviceEnvironments hold the `environment` of every service of the
  // compose files, started or not, for the redaction of its secrets.
  serviceEnvironments: ServiceEnvironment[] = [];
  // dotEnv holds the variables of the project's .env file. They feed the
  // interpolation of compose files, and the Report redacts the secret ones.
  dotEnv = new Map<string, string>();
  // composeProblems lists the compose files that could not be read.
  composeProblems: ComposeProblem[] = [];
  // composeFilesNotUsed lists the compose-named files that could be read and
  // contributed nothing, by path, with the text of their Limitation
  // compose_files_not_used.
  composeFilesNotUsed: ComposeNotUsed[] = [];
  // composeKeysNotFollowed lists the services (and files with a top-level
  // `include`) whose keys `extends`, `env_file`, `profiles` and `include` the
  // Run does not follow, for the Limitation compose_keys_not_followed.
  composeKeysNotFollowed: ComposeKeysNotFollowed[] = [];
  // runKey stands for the Run that discovered the project. The views that
  // withTestFiles makes copy it, so they share what is kept per Run (the
  // target index of the checks folder), and another Run has another key.
  readonly runKey: object = {};

  constructor(root: string) {
    this.root = root;
  }

  // contextByID returns the Context with the given ID.
  contextByID(id: string): Context | null {
    return this.contexts.find((c) => c.id === id) ?? null;
  }

  // withTestFiles: see withTestFiles in loadedfiles.ts.
  withTestFiles(loaded: readonly TestFile[]): Project {
    return withTestFiles(this, loaded);
  }

  // movedTestFiles: see movedTestFiles in loadedfiles.ts.
  movedTestFiles(pkg: Package, loaded: readonly TestFile[]): TestFile[] {
    return movedTestFiles(this, pkg, loaded);
  }
}

// classifierOf returns the Classifier that knows the packages of the project,
// for a Check that needs to say which build folder holds a Build output file.
export function classifierOf(proj: Project): Classifier {
  return new Classifier(new Set(proj.packages.map((p) => p.path)));
}

// discover reads root. It never follows symlinks and never reads outside it.
// It throws an Error "discovery: <Go's error text>" when a folder cannot be
// read. It works without a turn of the event loop: a Run and `list-checks`
// use discoverAsync, which gives the same Project.
export function discover(root: string): Project {
  return finish(discovering(root));
}

// discoverAsync is discover that gives the event loop a turn at least every
// 50 ms and stops when signal ends: it rejects as a Docker call does for a
// signal that has ended, with "context canceled" or "context deadline
// exceeded".
export function discoverAsync(
  root: string,
  signal: AbortSignal,
): Promise<Project> {
  return finishAsync(discovering(root), signal);
}

// discovering is the work of discover and discoverAsync, which yield between
// the items it loops over.
function* discovering(root: string): Steps<Project> {
  const paths: string[] = [];
  try {
    for (const rel of walk(root)) {
      if (rel !== undefined) paths.push(rel);
      yield;
    }
  } catch (e) {
    // A folder or file that cannot be read is for the user to fix; anything
    // else is a bug.
    const message = "discovery: " + errorMessage(e);
    throw e instanceof GoError
      ? new ExpectedFailure(message, { cause: e })
      : new Error(message, { cause: e });
  }
  paths.sort(compareBytes);
  yield;

  // The packages come first, in path order, because the File classes depend
  // on them: dist, build and coverage are Build output only directly in a
  // package's folder, and a package.json that only marks the type is no
  // package (see PackageFolders).
  const proj = new Project(root);
  const folders = new PackageFolders(root, new Set(paths));
  const manifestFolders = paths
    .filter((p) => base(p) === "package.json")
    .map((p) => dir(p))
    .sort(packageOrder);
  for (const folder of manifestFolders) {
    const manifest = folder === "." ? "package.json" : folder + "/package.json";
    if (folders.consider(manifest)) proj.packages.push(new Package(folder));
    yield;
  }
  const files: File[] = [];
  for (const rel of paths) {
    files.push({
      path: rel,
      packageRel: "",
      class: folders.classifier.classify(rel),
      contextID: "",
    });
    yield;
  }

  proj.contexts.push({
    id: "C-0001",
    kind: ContextProject,
    path: ".",
    node: null,
    npm_version: null,
    tools: [],
    limits: containerLimits(),
    package: null,
  });
  proj.packages.forEach((pkg, i) => {
    pkg.contextID = "C-" + String(i + 2).padStart(4, "0");
  });
  yield;

  for (const f of files) {
    const pkg = nearestPackage(proj.packages, f.path);
    if (pkg === null) {
      f.contextID = "C-0001";
      f.packageRel = f.path;
    } else {
      f.contextID = pkg.contextID;
      f.packageRel =
        pkg.path === "." ? f.path : trimPrefix(f.path, pkg.path + "/");
      pkg.files.push({ ...f });
    }
    yield;
  }
  proj.files = files;

  [
    proj.services,
    proj.composeProblems,
    proj.serviceEnvironments,
    proj.composeFilesNotUsed,
    proj.composeKeysNotFollowed,
  ] = readCompose(root);
  proj.dotEnv = readDotEnv(root, ".env");
  yield;
  yield* readInstallInfo(root, proj.packages);
  yield* readNodeInfo(root, proj.packages);
  yield* readTestInfo(root, proj);
  yield* readServiceRefs(root, proj);
  const initAnalysis = yield* findInitServices(root, proj);
  proj.initServices = initAnalysis.initServices;
  proj.serviceClasses = initAnalysis.classes;
  yield* readInitServiceRefs(root, proj);
  for (const pkg of proj.packages) {
    pkg.buildStepReason = buildStepReason(root, pkg, pkg.files);
    proj.contexts.push({
      id: pkg.contextID,
      kind: ContextPackage,
      path: pkg.path,
      node: nodeRuntimeFor(pkg),
      npm_version: null,
      tools: [],
      limits: containerLimits(),
      package: pkg,
    });
    yield;
  }
  return proj;
}

function trimPrefix(s: string, prefix: string): string {
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}

// walk is filepath.WalkDir without following symbolic links: it yields the
// root-relative "/" path of every entry that is not a folder, in byte order
// of names, and undefined for every folder it has read. node_modules folders
// and .git folders, files and links are skipped at any depth. A folder that cannot be read stops the
// walk with Go's error text.
function* walk(root: string): Generator<string | undefined, void, undefined> {
  let rootInfo;
  try {
    rootInfo = lstatSync(root);
  } catch (e) {
    throw pathError("lstat", root, e);
  }
  if (!rootInfo.isDirectory()) {
    yield ".";
    return;
  }
  const rootName = base(root);
  if (rootName === "node_modules" || rootName === ".git") return;
  const stack: string[] = [""];
  while (stack.length > 0) {
    const rel = stack.pop() ?? "";
    const abs = rel === "" ? root : join(root, rel);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (e) {
      throw pathError("open", abs, e);
    }
    entries.sort((a, b) => compareBytes(a.name, b.name));
    // Folders are walked where they sort, before the entries after them.
    const dirs: string[] = [];
    for (const e of entries) {
      const p = rel === "" ? e.name : rel + "/" + e.name;
      // A `.git` file or link (a worktree, a submodule) is repository data
      // as a `.git` folder is, and the Snapshot leaves it out too: a Run
      // never sees it, so `list-checks` does not count it.
      if (e.name === ".git") continue;
      if (e.isDirectory()) {
        if (e.name === "node_modules") continue;
        dirs.push(p);
        continue;
      }
      yield p;
    }
    for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i] ?? "");
    yield undefined;
  }
}

function containerLimits(): resultset.ContainerLimit {
  return { cpus: ContainerCPUs, memory_mb: ContainerMemoryMB };
}

// packageOrder orders the root package first, then by path.
function packageOrder(a: string, b: string): number {
  if (a === b) return 0;
  if (a === ".") return -1;
  if (b === ".") return 1;
  return compareBytes(a, b);
}

// nearestPackage returns the package with the longest path that encloses
// file.
function nearestPackage(
  pkgs: readonly Package[],
  file: string,
): Package | null {
  let best: Package | null = null;
  let bestLen = -1;
  for (const p of pkgs) {
    let length = Buffer.byteLength(p.path, "utf8");
    if (p.path === ".") {
      length = 0;
    } else if (!file.startsWith(p.path + "/")) {
      continue;
    }
    if (length > bestLen) {
      best = p;
      bestLen = length;
    }
  }
  return best;
}
